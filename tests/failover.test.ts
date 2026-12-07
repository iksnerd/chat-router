import { APICallError, LoadAPIKeyError, streamText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { FIRST_CHUNK_TIMEOUT_MS, LAST_FIRST_CHUNK_TIMEOUT_MS, firstChunkTimeoutMs, isFailoverError, streamWithFailover } from "../src/failover";
import { collect, streamingModel } from "./helpers";

type Part = { type: string; error?: unknown; text?: string; finishReason?: string };
type Candidate = { id: string };

const primary: Candidate = { id: "primary" };
const secondary: Candidate = { id: "secondary" };
const tertiary: Candidate = { id: "tertiary" };

/** With `isOpen`, the stream stays open after its last part, like a live provider response. */
function streamOf(parts: Part[], onCancel?: () => void, isOpen = false): ReadableStream<Part> {
  let index = 0;
  return new ReadableStream<Part>({
    pull(controller) {
      if (index < parts.length) controller.enqueue(parts[index++]);
      else if (!isOpen) controller.close();
    },
    cancel() {
      onCancel?.();
    },
  });
}

const healthy: Part[] = [{ type: "start" }, { type: "start-step" }, { type: "text-delta", text: "hi" }, { type: "finish" }];
const failing = (statusCode: number): Part[] => [
  { type: "start" },
  { type: "start-step" },
  { type: "error", error: { statusCode } },
];

function starter(byId: Record<string, Part[]>, onCancel?: (id: string) => void) {
  return vi.fn((candidate: Candidate) => ({
    stream: streamOf(byId[candidate.id], () => onCancel?.(candidate.id), Boolean(onCancel)),
  }));
}

describe("firstChunkTimeoutMs", () => {
  it("gives a model that may still fail over a short wait, and the last model a longer one, never none", () => {
    expect(firstChunkTimeoutMs(false)).toBe(FIRST_CHUNK_TIMEOUT_MS);
    expect(firstChunkTimeoutMs(true)).toBe(LAST_FIRST_CHUNK_TIMEOUT_MS);
    expect(LAST_FIRST_CHUNK_TIMEOUT_MS).toBeGreaterThan(FIRST_CHUNK_TIMEOUT_MS);
    expect(Number.isFinite(LAST_FIRST_CHUNK_TIMEOUT_MS)).toBe(true);
  });
});

describe("streamWithFailover guard", () => {
  const passThrough = <T,>(_candidate: Candidate, run: () => Promise<T>) => run();

  it("runs each attempt through the guard, and lets the guard see a failover error as a throw", async () => {
    const seen: unknown[] = [];
    const guard = async <T,>(candidate: Candidate, run: () => Promise<T>) => {
      try {
        return await run();
      } catch (error) {
        seen.push([candidate.id, error]);
        throw error;
      }
    };
    const start = starter({ primary: failing(429), secondary: healthy });
    const result = await streamWithFailover([primary, secondary], start, { guard });
    expect(result.candidate).toBe(secondary);
    expect(seen).toEqual([["primary", { statusCode: 429 }]]);
  });

  it("does not show the guard a bad request or a healthy stream", async () => {
    const seen: unknown[] = [];
    const guard = async <T,>(candidate: Candidate, run: () => Promise<T>) => {
      try {
        return await run();
      } catch (error) {
        seen.push(error);
        throw error;
      }
    };
    await streamWithFailover([primary, secondary], starter({ primary: healthy, secondary: [] }), { guard });
    await streamWithFailover([primary, secondary], starter({ primary: failing(400), secondary: [] }), { guard });
    expect(seen).toEqual([]);
  });

  it("skips a candidate the guard refuses, without starting it", async () => {
    const refusal = new Error("circuit open");
    const guard = async <T,>(candidate: Candidate, run: () => Promise<T>) => {
      if (candidate.id === "primary") throw refusal;
      return run();
    };
    const start = starter({ primary: healthy, secondary: healthy });
    const result = await streamWithFailover([primary, secondary], start, { guard });
    expect(result.candidate).toBe(secondary);
    expect(result.skipped).toEqual([{ candidate: primary, error: refusal }]);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("still tries the last candidate when the guard refuses it, since nothing else is left", async () => {
    const guard = async <T,>(_candidate: Candidate, _run: () => Promise<T>): Promise<T> => {
      throw new Error("circuit open");
    };
    const start = starter({ primary: healthy });
    const result = await streamWithFailover([primary], start, { guard });
    expect(result.candidate).toBe(primary);
    expect(await collect(result.stream)).toEqual(healthy);
  });

  it("behaves as before with a pass-through guard", async () => {
    const result = await streamWithFailover([primary, secondary], starter({ primary: failing(503), secondary: healthy }), { guard: passThrough });
    expect(result.candidate).toBe(secondary);
  });
});

describe("streamWithFailover", () => {
  it("rejects an empty candidate list", async () => {
    await expect(streamWithFailover([], starter({}))).rejects.toThrow();
  });

  it("commits a healthy primary without calling the next candidate", async () => {
    const start = starter({ primary: healthy, secondary: [] });
    const result = await streamWithFailover([primary, secondary], start);
    expect(start).toHaveBeenCalledTimes(1);
    expect(result.candidate).toBe(primary);
    expect(result.skipped).toEqual([]);
    expect(await collect(result.stream)).toEqual(healthy);
  });

  it("fails over after bookkeeping parts and an error part", async () => {
    const cancelled: string[] = [];
    const start = vi.fn((candidate: Candidate) => ({
      stream:
        candidate.id === "primary"
          ? streamOf(failing(429), () => cancelled.push("primary"), true)
          : streamOf(healthy),
    }));
    const result = await streamWithFailover([primary, secondary], start);
    expect(result.candidate).toBe(secondary);
    expect(result.skipped).toEqual([{ candidate: primary, error: { statusCode: 429 } }]);
    expect(await collect(result.stream)).toEqual(healthy);
    expect(cancelled).toEqual(["primary"]);
  });

  it("fails over when start throws a 503", async () => {
    const start = vi.fn((candidate: Candidate) => {
      if (candidate.id === "primary") throw { status: 503 };
      return { stream: streamOf(healthy) };
    });
    const result = await streamWithFailover([primary, secondary], start);
    expect(result.candidate).toBe(secondary);
    expect(result.skipped).toHaveLength(1);
  });

  it("fails over when start rejects", async () => {
    const start = vi.fn(async (candidate: Candidate) => {
      if (candidate.id === "primary") throw { statusCode: 500 };
      return { stream: streamOf(healthy) };
    });
    const result = await streamWithFailover([primary, secondary], start);
    expect(result.candidate).toBe(secondary);
  });

  it("fails over when the first read rejects", async () => {
    const broken = new ReadableStream<Part>({
      pull(controller) {
        controller.error({ statusCode: 502 });
      },
    });
    const start = vi.fn((candidate: Candidate) => ({
      stream: candidate.id === "primary" ? broken : streamOf(healthy),
    }));
    const result = await streamWithFailover([primary, secondary], start);
    expect(result.candidate).toBe(secondary);
  });

  it("survives two failures then succeeds", async () => {
    const start = starter({ primary: failing(429), secondary: failing(503), tertiary: healthy });
    const result = await streamWithFailover([primary, secondary, tertiary], start);
    expect(result.candidate).toBe(tertiary);
    expect(result.skipped.map((entry) => entry.candidate.id)).toEqual(["primary", "secondary"]);
    expect(await collect(result.stream)).toEqual(healthy);
  });

  it("does not fail over on a 400 and replays the error part", async () => {
    const start = starter({ primary: failing(400), secondary: healthy });
    const result = await streamWithFailover([primary, secondary], start);
    expect(start).toHaveBeenCalledTimes(1);
    expect(result.candidate).toBe(primary);
    expect(result.skipped).toEqual([]);
    expect(await collect(result.stream)).toEqual(failing(400));
  });

  it("commits the last candidate when it fails with a 429", async () => {
    const start = starter({ primary: failing(503), secondary: failing(429) });
    const result = await streamWithFailover([primary, secondary], start);
    expect(result.candidate).toBe(secondary);
    expect(result.skipped).toHaveLength(1);
    expect(await collect(result.stream)).toEqual(failing(429));
  });

  it("passes an error after the first text part through unchanged", async () => {
    const parts: Part[] = [
      { type: "start" },
      { type: "start-step" },
      { type: "text-delta", text: "partial" },
      { type: "error", error: { statusCode: 429 } },
    ];
    const start = starter({ primary: parts, secondary: healthy });
    const result = await streamWithFailover([primary, secondary], start);
    expect(start).toHaveBeenCalledTimes(1);
    expect(await collect(result.stream)).toEqual(parts);
  });

  it("does not fail over once the signal is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const start = starter({ primary: failing(429), secondary: healthy });
    const result = await streamWithFailover([primary, secondary], start, { signal: controller.signal });
    expect(start).toHaveBeenCalledTimes(1);
    expect(await collect(result.stream)).toEqual(failing(429));
  });

  it("commits a stream that ends with only bookkeeping parts", async () => {
    const parts: Part[] = [{ type: "start" }, { type: "start-step" }];
    const result = await streamWithFailover([primary, secondary], starter({ primary: parts, secondary: healthy }));
    expect(result.candidate).toBe(primary);
    expect(await collect(result.stream)).toEqual(parts);
  });

  it("propagates cancel to the underlying stream", async () => {
    const cancelled: string[] = [];
    const result = await streamWithFailover([primary], starter({ primary: healthy }, (id) => cancelled.push(id)));
    await result.stream.cancel();
    expect(cancelled).toEqual(["primary"]);
  });
});

describe("streamWithFailover with a silent provider", () => {
  type Hanging = { id: string; model: MockLanguageModelV4 };

  /** Accepts the request, sends the stream-start marker, then never produces content. */
  const silentModel = () =>
    new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
          },
        }),
      }),
    } as ConstructorParameters<typeof MockLanguageModelV4>[0]);

  const startReal = (candidate: Hanging, timeout?: { firstChunkMs: number }) =>
    streamText({ model: candidate.model, prompt: "hi", timeout });

  it("reports a first-chunk timeout as an abort part naming TimeoutError", async () => {
    const parts = await collect(startReal({ id: "silent", model: silentModel() }, { firstChunkMs: 30 }).stream);
    expect(parts.at(-1)).toMatchObject({ type: "abort", reason: expect.stringMatching(/^TimeoutError: /) });
  });

  it("reports a caller abort as an abort part naming AbortError", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const result = streamText({ model: silentModel(), prompt: "hi", abortSignal: controller.signal });
    const parts = await collect(result.stream);
    expect(parts.at(-1)).toMatchObject({ type: "abort", reason: expect.stringMatching(/^AbortError: /) });
  });

  it("fails over from a hanging candidate to one that answers", async () => {
    const hanging: Hanging = { id: "hanging", model: silentModel() };
    const answering: Hanging = { id: "answering", model: streamingModel([{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "hi" }, { type: "text-end", id: "t" }]) };
    const result = await streamWithFailover([hanging, answering], (candidate) => startReal(candidate, { firstChunkMs: 30 }));
    expect(result.candidate).toBe(answering);
    expect(result.skipped.map((entry) => entry.candidate)).toEqual([hanging]);
    const parts = await collect(result.stream);
    expect(parts.map((part) => part.type)).toContain("text-delta");
  });

  it("does not fail over when the caller aborts", async () => {
    const hanging: Hanging = { id: "hanging", model: silentModel() };
    const answering: Hanging = { id: "answering", model: streamingModel([]) };
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const result = await streamWithFailover(
      [hanging, answering],
      (candidate) => streamText({ model: candidate.model, prompt: "hi", abortSignal: controller.signal }),
      { signal: controller.signal },
    );
    expect(result.candidate).toBe(hanging);
    expect(result.skipped).toEqual([]);
  });
});

describe("streamWithFailover with a finish that reports an error", () => {
  const finishedWithError = (type: "finish" | "finish-step"): Part[] => [
    { type: "start" },
    { type: "start-step" },
    { type, finishReason: "error" },
  ];

  it.each(["finish", "finish-step"] as const)("fails over when %s with reason error is the first output", async (type) => {
    const start = starter({ primary: finishedWithError(type), secondary: healthy });
    const result = await streamWithFailover([primary, secondary], start);
    expect(result.candidate).toBe(secondary);
    expect(result.skipped).toHaveLength(1);
    expect(isFailoverError(result.skipped[0].error)).toBe(true);
  });

  it("commits the last candidate that finishes with an error", async () => {
    const parts = finishedWithError("finish");
    const result = await streamWithFailover([primary], starter({ primary: parts }));
    expect(await collect(result.stream)).toEqual(parts);
  });

  it("commits an empty answer that finishes with reason stop", async () => {
    const parts: Part[] = [{ type: "start" }, { type: "start-step" }, { type: "finish-step", finishReason: "stop" }, { type: "finish", finishReason: "stop" }];
    const start = starter({ primary: parts, secondary: healthy });
    const result = await streamWithFailover([primary, secondary], start);
    expect(result.candidate).toBe(primary);
    expect(await collect(result.stream)).toEqual(parts);
  });

  it("does not fail over when the error part came first", async () => {
    const parts: Part[] = [{ type: "start" }, { type: "error", error: { statusCode: 400 } }, { type: "finish", finishReason: "error" }];
    const result = await streamWithFailover([primary, secondary], starter({ primary: parts, secondary: healthy }));
    expect(result.candidate).toBe(primary);
  });
});

describe("isFailoverError", () => {
  const apiError = (statusCode: number) =>
    new APICallError({ message: "failed", url: "https://example.test", requestBodyValues: {}, statusCode });

  it.each([408, 429, 401, 403, 404, 500, 503])("is true for status %i", (status) => {
    expect(isFailoverError({ statusCode: status })).toBe(true);
    expect(isFailoverError({ status })).toBe(true);
    expect(isFailoverError(apiError(status))).toBe(true);
  });

  it.each([400, 413, 422])("is false for status %i", (status) => {
    expect(isFailoverError({ statusCode: status })).toBe(false);
    expect(isFailoverError(apiError(status))).toBe(false);
  });

  it("looks through cause, lastError and errors", () => {
    expect(isFailoverError({ cause: { statusCode: 429 } })).toBe(true);
    expect(isFailoverError({ lastError: apiError(503) })).toBe(true);
    expect(isFailoverError({ errors: [{ statusCode: 400 }, { statusCode: 500 }] })).toBe(true);
    expect(isFailoverError({ errors: [{ statusCode: 400 }] })).toBe(false);
  });

  it("is true for a missing API key", () => {
    expect(isFailoverError(new LoadAPIKeyError({ message: "no key" }))).toBe(true);
  });

  it("is true for network failures", () => {
    expect(isFailoverError(new TypeError("fetch failed"))).toBe(true);
    for (const code of ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"]) {
      expect(isFailoverError(Object.assign(new Error("net"), { code }))).toBe(true);
    }
  });

  it("is true for a timeout and false for a caller abort", () => {
    expect(isFailoverError({ name: "TimeoutError", message: "First chunk timeout of 30ms exceeded" })).toBe(true);
    expect(isFailoverError(new DOMException("timed out", "TimeoutError"))).toBe(true);
    expect(isFailoverError({ name: "AbortError", message: "This operation was aborted" })).toBe(false);
    expect(isFailoverError({ name: "AbortError", cause: { name: "TimeoutError" } })).toBe(false);
  });

  it("is false for aborts and unknown values", () => {
    expect(isFailoverError(new DOMException("aborted", "AbortError"))).toBe(false);
    expect(isFailoverError(new Error("boom"))).toBe(false);
    expect(isFailoverError(new TypeError("other"))).toBe(false);
    expect(isFailoverError("429")).toBe(false);
    expect(isFailoverError(undefined)).toBe(false);
  });
});
