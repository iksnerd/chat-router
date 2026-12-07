import { APICallError, isStepCount, streamText, tool, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { describe, expect, it, vi } from "vitest";
import { isFailoverError } from "../src/failover";
import { MAX_RATE_LIMIT_WAIT_MS, MAX_STEP_RETRY_WAIT_MS, retryAfterMs, retryLaterSteps } from "../src/step-retry";

const unavailable = (statusCode = 503) =>
  new APICallError({
    message: "This model is currently experiencing high demand.",
    url: "https://x.test",
    requestBodyValues: {},
    statusCode,
  });

const unavailableWithHint = (retryAfterSeconds: string) =>
  new APICallError({
    message: "This model is currently experiencing high demand.",
    url: "https://x.test",
    requestBodyValues: {},
    statusCode: 503,
    responseHeaders: { "retry-after": retryAfterSeconds },
  });

/** A sleep that returns at once and records the waits it was asked for. */
const recordingSleep = () => vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>().mockResolvedValue(undefined);

const rateLimit = (headers: Record<string, string> = {}, message = "Rate limit reached") =>
  new APICallError({
    message,
    url: "https://x.test",
    requestBodyValues: {},
    statusCode: 429,
    responseHeaders: headers,
  });

type Call = () => Promise<{ stream: string }>;
// A call's string stands in for a stream of one text part, and run reads the answer back as a string.
const textStream = (text: string) =>
  new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "text-delta", id: "t", delta: text });
      controller.close();
    },
  });
const run = async (middleware: ReturnType<typeof retryLaterSteps>, call: Call, abortSignal?: AbortSignal) => {
  const result = await (middleware.wrapStream as unknown as (o: unknown) => Promise<{ stream: ReadableStream<{ delta: string }> }>)({
    doStream: async () => ({ stream: textStream((await call()).stream) }),
    params: { abortSignal },
    model: { modelId: "test-model" },
  });
  let text = "";
  for (const reader = result.stream.getReader(); ; ) {
    const { done, value } = await reader.read();
    if (done) return { stream: text };
    text += value.delta;
  }
};

describe("retryAfterMs", () => {
  it("reads retry-after-ms, then retry-after in seconds", () => {
    expect(retryAfterMs(rateLimit({ "retry-after-ms": "1500" }))).toBe(1500);
    expect(retryAfterMs(rateLimit({ "retry-after": "3" }))).toBe(3000);
  });
  it("falls back to the 'try again in' text a provider puts in the message", () => {
    expect(retryAfterMs(rateLimit({}, "Limit 8000, Used 3922. Please try again in 2.6475s. Need more tokens?"))).toBe(2648);
    expect(retryAfterMs(rateLimit({}, "Please try again in 350ms."))).toBe(350);
  });
  it("is undefined for a 429 that says nothing, and for any other error", () => {
    expect(retryAfterMs(rateLimit())).toBeUndefined();
    expect(retryAfterMs(new Error("try again in 2s"))).toBeUndefined();
  });

  it.each([
    ["24.5s", 24_500],
    ["300ms", 300],
    ["1m2.5s", 62_500],
    ["2m", 120_000],
    ["3", 3000],
  ])("reads Groq's x-ratelimit-reset-tokens and -requests duration %s", (value, expected) => {
    expect(retryAfterMs(rateLimit({ "x-ratelimit-reset-tokens": value }))).toBe(expected);
    expect(retryAfterMs(rateLimit({ "x-ratelimit-reset-requests": value }))).toBe(expected);
  });
  it("ignores a rate limit header it cannot read", () => {
    expect(retryAfterMs(rateLimit({ "x-ratelimit-reset-tokens": "soon" }))).toBeUndefined();
    expect(retryAfterMs(rateLimit({ "x-ratelimit-reset-tokens": "soon" }, "Please try again in 350ms."))).toBe(350);
  });
  it("takes the longest of the rate limit headers and the hint", () => {
    expect(retryAfterMs(rateLimit({ "x-ratelimit-reset-tokens": "24s", "retry-after": "1" }))).toBe(24_000);
    expect(retryAfterMs(rateLimit({ "x-ratelimit-reset-tokens": "300ms", "retry-after": "5" }))).toBe(5000);
    expect(retryAfterMs(rateLimit({ "x-ratelimit-reset-tokens": "24s", "x-ratelimit-reset-requests": "2s" }))).toBe(24_000);
    expect(retryAfterMs(rateLimit({ "x-ratelimit-reset-tokens": "24s" }, "Please try again in 300ms."))).toBe(24_000);
  });
  it("uses only the reset header of the limit that was hit", () => {
    // Live Groq reply: a tokens a minute limit, with the 1000-requests window still 1m26s from resetting.
    const headers = { "retry-after": "16", "x-ratelimit-reset-tokens": "27.457s", "x-ratelimit-reset-requests": "1m26.4s" };
    const tpm = "Rate limit reached for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000, Used 6020, Requested 4074.";
    expect(retryAfterMs(rateLimit(headers, tpm))).toBe(27_457);
    const rpm = "Rate limit reached for model `x` on requests per minute (RPM): Limit 30, Used 30, Requested 1.";
    expect(retryAfterMs(rateLimit({ "x-ratelimit-reset-tokens": "2s", "x-ratelimit-reset-requests": "9s" }, rpm))).toBe(9000);
  });
});

describe("retryLaterSteps", () => {
  it("leaves the first call alone, so failover still sees a 429 at once", async () => {
    const sleep = recordingSleep();
    const doStream = vi.fn<Call>().mockRejectedValue(rateLimit({ "retry-after": "1" }));
    await expect(run(retryLaterSteps({ sleep }), doStream)).rejects.toThrow("Rate limit");
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("waits out the retry-after and retries a later step once", async () => {
    const sleep = recordingSleep();
    const middleware = retryLaterSteps({ sleep });
    await run(middleware, async () => ({ stream: "step 1" }));
    const doStream = vi
      .fn<Call>()
      .mockRejectedValueOnce(rateLimit({ "retry-after": "2" }))
      .mockResolvedValueOnce({ stream: "step 2" });
    await expect(run(middleware, doStream)).resolves.toEqual({
      stream: "step 2",
    });
    expect(doStream).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2000, undefined);
  });

  it("retries twice at most", async () => {
    const middleware = retryLaterSteps({ sleep: async () => undefined, log: () => undefined });
    await run(middleware, async () => ({ stream: "step 1" }));
    const doStream = vi.fn<Call>().mockRejectedValue(rateLimit({ "retry-after": "1" }));
    await expect(run(middleware, doStream)).rejects.toThrow("Rate limit");
    expect(doStream).toHaveBeenCalledTimes(3);
  });

  it("does not wait longer than the cap for an error that is not a rate limit", async () => {
    const sleep = recordingSleep();
    const middleware = retryLaterSteps({ sleep });
    await run(middleware, async () => ({ stream: "step 1" }));
    const doStream = vi.fn<Call>().mockRejectedValue(unavailableWithHint(String(MAX_STEP_RETRY_WAIT_MS / 1000 + 1)));
    await expect(run(middleware, doStream)).rejects.toThrow("high demand");
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("waits out a rate limit reset that the hint understates", async () => {
    const sleep = recordingSleep();
    const middleware = retryLaterSteps({ sleep, log: () => undefined });
    await run(middleware, async () => ({ stream: "step 1" }));
    const doStream = vi
      .fn<Call>()
      .mockRejectedValueOnce(rateLimit({ "retry-after": "1", "x-ratelimit-reset-tokens": "24s" }, "Please try again in 300ms."))
      .mockResolvedValueOnce({ stream: "step 2" });
    await expect(run(middleware, doStream)).resolves.toEqual({ stream: "step 2" });
    expect(sleep).toHaveBeenCalledWith(24_000, undefined);
  });

  it("retries a 429 that resets exactly at the rate limit cap, and logs the real wait", async () => {
    const log = vi.fn();
    const middleware = retryLaterSteps({ sleep: async () => undefined, log });
    await run(middleware, async () => ({ stream: "step 1" }));
    const doStream = vi
      .fn<Call>()
      .mockRejectedValueOnce(rateLimit({ "x-ratelimit-reset-tokens": `${MAX_RATE_LIMIT_WAIT_MS / 1000}s` }))
      .mockResolvedValueOnce({ stream: "step 2" });
    await expect(run(middleware, doStream)).resolves.toEqual({ stream: "step 2" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`waiting ${MAX_RATE_LIMIT_WAIT_MS} ms`));
  });

  it("does not wait for a rate limit that resets after the rate limit cap", async () => {
    const sleep = recordingSleep();
    const middleware = retryLaterSteps({ sleep });
    await run(middleware, async () => ({ stream: "step 1" }));
    const doStream = vi.fn<Call>().mockRejectedValue(rateLimit({ "x-ratelimit-reset-tokens": `${MAX_RATE_LIMIT_WAIT_MS / 1000 + 1}s` }));
    await expect(run(middleware, doStream)).rejects.toThrow("Rate limit");
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("does not give a 503 the longer rate limit wait", async () => {
    const sleep = recordingSleep();
    const middleware = retryLaterSteps({ sleep });
    await run(middleware, async () => ({ stream: "step 1" }));
    const doStream = vi.fn<Call>().mockRejectedValue(unavailableWithHint("24"));
    await expect(run(middleware, doStream)).rejects.toThrow("high demand");
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("stops when the caller aborts during the wait", async () => {
    const controller = new AbortController();
    const sleep = vi.fn(async () => controller.abort());
    const middleware = retryLaterSteps({ sleep, log: () => undefined });
    await run(middleware, async () => ({ stream: "step 1" }));
    const doStream = vi.fn<Call>().mockRejectedValue(rateLimit({ "x-ratelimit-reset-tokens": "24s" }));
    await expect(run(middleware, doStream, controller.signal)).rejects.toThrow("Rate limit");
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(doStream).toHaveBeenCalledTimes(1);
  });

  it("retries a 503 with no hint after 2 s, then 4 s, and then gives up", async () => {
    const sleep = recordingSleep();
    const middleware = retryLaterSteps({ sleep, log: () => undefined });
    await run(middleware, async () => ({ stream: "step 1" }));
    const doStream = vi.fn<Call>().mockRejectedValue(unavailable());
    await expect(run(middleware, doStream)).rejects.toThrow("high demand");
    expect(doStream).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([2000, 4000]);
  });

  it("answers once the provider recovers", async () => {
    const middleware = retryLaterSteps({ sleep: async () => undefined, log: () => undefined });
    await run(middleware, async () => ({ stream: "step 1" }));
    const doStream = vi.fn<Call>().mockRejectedValueOnce(unavailable()).mockResolvedValueOnce({ stream: "step 2" });
    await expect(run(middleware, doStream)).resolves.toEqual({ stream: "step 2" });
  });

  it("does not retry an error the provider marks as final", async () => {
    const middleware = retryLaterSteps({ sleep: async () => undefined });
    await run(middleware, async () => ({ stream: "step 1" }));
    const doStream = vi.fn<Call>().mockRejectedValue(unavailable(400));
    await expect(run(middleware, doStream)).rejects.toThrow("high demand");
    expect(doStream).toHaveBeenCalledTimes(1);
  });

  it("says what it is waiting for", async () => {
    const log = vi.fn();
    const middleware = retryLaterSteps({ sleep: async () => undefined, log });
    await run(middleware, async () => ({ stream: "step 1" }));
    await run(middleware, vi.fn<Call>().mockRejectedValueOnce(unavailable()).mockResolvedValueOnce({ stream: "step 2" }));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("503"));
  });

  it("does not retry other errors, or after the caller aborted", async () => {
    const middleware = retryLaterSteps({ sleep: async () => undefined });
    await run(middleware, async () => ({ stream: "step 1" }));
    const bad = vi.fn<Call>().mockRejectedValue(new Error("boom"));
    await expect(run(middleware, bad)).rejects.toThrow("boom");
    expect(bad).toHaveBeenCalledTimes(1);
    const controller = new AbortController();
    controller.abort();
    const limited = vi.fn<Call>().mockRejectedValue(rateLimit({ "retry-after": "1" }));
    await expect(run(middleware, limited, controller.signal)).rejects.toThrow("Rate limit");
    expect(limited).toHaveBeenCalledTimes(1);
  });
});

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const reply = (chunks: object[], finishReason: string) => ({
  stream: new ReadableStream({
    start(controller) {
      for (const chunk of [
        { type: "stream-start", warnings: [] },
        ...chunks,
        { type: "finish", finishReason: { unified: finishReason }, usage },
      ])
        controller.enqueue(chunk);
      controller.close();
    },
  }),
});

describe("in a tool loop", () => {
  it("a 429 on step 2 waits and is answered, and the first step's tool result is kept", async () => {
    const calls: string[] = [];
    const base = new MockLanguageModelV4({
      doStream: async () => {
        calls.push("call");
        if (calls.length === 1) {
          return reply([{ type: "tool-call", toolCallId: "c1", toolName: "look", input: "{}" }], "tool-calls");
        }
        if (calls.length === 2) throw rateLimit({ "retry-after-ms": "5" });
        return reply(
          [
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: "done" },
            { type: "text-end", id: "t" },
          ],
          "stop"
        );
      },
    } as ConstructorParameters<typeof MockLanguageModelV4>[0]);
    const result = streamText({
      model: wrapLanguageModel({ model: base, middleware: retryLaterSteps() }),
      prompt: "go",
      tools: { look: tool({ description: "look", inputSchema: z.object({}), execute: async () => "seen" }) },
      stopWhen: isStepCount(3),
      maxRetries: 0,
    });
    expect(await result.text).toBe("done");
    expect(calls).toHaveLength(3);
  });
});

describe("a provider that rejects a tool call", () => {
  const rejection =
    "Tool call validation failed: parameters for tool search_code did not match schema: errors: [`/context`: expected string, but got number]";
  const note = (text = rejection) => ({
    role: "user",
    content: [{ type: "text", text: `Your last tool call was rejected: ${text}. Call the tool again with arguments that match its schema.` }],
  });
  const prompt = [
    { role: "system", content: "be brief" },
    { role: "user", content: [{ type: "text", text: "go" }] },
  ];
  const toolCall = { type: "tool-call", toolCallId: "c1", toolName: "search_code", input: '{"context":"3"}' };
  const answer = () =>
    reply(
      [
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "done" },
        { type: "text-end", id: "t" },
      ],
      "stop"
    );

  /** Groq's reply to a tool call that breaks its schema: HTTP 400, with the code only in the raw body. */
  const thrownRejection = (message = rejection) =>
    new APICallError({
      message,
      url: "https://x.test",
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({ error: { message, type: "invalid_request_error", code: "tool_use_failed", failed_generation: "..." } }),
      data: { error: { message, type: "invalid_request_error" } },
    });
  /** The same failure arriving inside the stream: the shape `createProviderStreamError` gives. */
  const streamRejection = (message = rejection) => ({
    type: "error",
    error: { message, type: "invalid_request_error", statusCode: 400, isRetryable: false, data: { error: { message, code: "tool_use_failed" } } },
  });
  /** A stream that carries `parts` and then an error, as Groq's does. */
  const failingReply = (parts: object[], error: object = streamRejection()) => reply([...parts, error], "error");

  const harness = (...steps: (Error | ReturnType<typeof reply>)[]) => {
    let next = 0;
    const base = new MockLanguageModelV4({
      doStream: async () => {
        const step = steps[next++];
        if (step instanceof Error) throw step;
        return step;
      },
    } as ConstructorParameters<typeof MockLanguageModelV4>[0]);
    const sleep = recordingSleep();
    const log = vi.fn();
    const model = wrapLanguageModel({ model: base, middleware: retryLaterSteps({ sleep, log }) });
    const parts = async () => {
      const received: Record<string, unknown>[] = [];
      const reader = (await model.doStream({ prompt } as Parameters<typeof model.doStream>[0])).stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return received;
        received.push(value as Record<string, unknown>);
      }
    };
    return { base, sleep, log, parts, model };
  };
  const types = (parts: Record<string, unknown>[]) => parts.map((part) => part.type);

  it("asks a thrown rejection again once, with the error as a user note after the prompt", async () => {
    const { base, parts, log } = harness(thrownRejection(), answer());
    expect(types(await parts())).toContain("text-delta");
    expect(base.doStreamCalls).toHaveLength(2);
    expect(base.doStreamCalls[1].prompt).toEqual([...prompt, note()]);
    expect(base.doStreamCalls[0].prompt).toEqual(prompt);
    expect(log).toHaveBeenCalledWith("chat: mock-model-id rejected a tool call, retrying once with the error");
  });

  it("recognises a thrown rejection by its tool_use_failed code alone", async () => {
    const error = new APICallError({
      message: "Failed to call a function.",
      url: "https://x.test",
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({ error: { message: "Failed to call a function.", type: "invalid_request_error", code: "tool_use_failed" } }),
    });
    const { base, parts } = harness(error, answer());
    await parts();
    expect(base.doStreamCalls).toHaveLength(2);
  });

  it("cuts the provider's message to 400 characters in the note", async () => {
    const { base, parts } = harness(thrownRejection(`tool call validation failed: ${"x".repeat(1000)}`), answer());
    await parts();
    const [{ text }] = (base.doStreamCalls[1].prompt.at(-1) as { content: { text: string }[] }).content;
    expect(text).toBe(note(`tool call validation failed: ${"x".repeat(1000)}`.slice(0, 400)).content[0].text);
  });

  it("retries a rejection on the first step too", async () => {
    const { base, parts } = harness(failingReply([]), answer());
    expect(types(await parts())).toContain("text-delta");
    expect(base.doStreamCalls).toHaveLength(2);
  });

  it("drops an error part that came before any output, closes open reasoning and prefixes the retry's reasoning ids", async () => {
    const reasoning = (id: string) => [
      { type: "reasoning-start", id },
      { type: "reasoning-delta", id, delta: "hm" },
    ];
    const { base, parts } = harness(
      failingReply(reasoning("reasoning-0")),
      reply(
        [
          ...reasoning("reasoning-0"),
          { type: "reasoning-end", id: "reasoning-0" },
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: "done" },
          { type: "text-end", id: "t" },
        ],
        "stop"
      )
    );
    const received = await parts();
    expect(received.filter((part) => part.type === "error")).toEqual([]);
    expect(received.filter((part) => part.type === "reasoning-end").map((part) => part.id)).toEqual(["reasoning-0", "retry-reasoning-0"]);
    expect(received.filter((part) => part.type === "reasoning-start").map((part) => part.id)).toEqual(["reasoning-0", "retry-reasoning-0"]);
    expect(received.filter((part) => part.type === "stream-start")).toHaveLength(1);
    expect(received.filter((part) => part.type === "finish")).toHaveLength(1);
    expect(base.doStreamCalls[1].prompt.at(-1)).toEqual(note());
  });

  it("passes an error part through once text or a tool call was forwarded, and does not retry", async () => {
    for (const visible of [{ type: "text-delta", id: "t", delta: "hi" }, toolCall]) {
      const { base, parts } = harness(failingReply([visible]), answer());
      const received = await parts();
      expect(types(received)).toContain("error");
      expect(received.find((part) => part.type === "error")).toEqual(streamRejection());
      expect(base.doStreamCalls).toHaveLength(1);
    }
  });

  it("lets a second rejection through unchanged: thrown, and as an error part", async () => {
    const thrown = harness(thrownRejection(), thrownRejection("tool call validation failed: again"));
    await expect(thrown.parts()).rejects.toThrow("again");
    expect(thrown.base.doStreamCalls).toHaveLength(2);

    const streamed = harness(failingReply([]), failingReply([], streamRejection("tool call validation failed: again")));
    const received = await streamed.parts();
    expect(received.filter((part) => part.type === "error")).toEqual([streamRejection("tool call validation failed: again")]);
    expect(streamed.base.doStreamCalls).toHaveLength(2);
  });

  it("leaves other errors alone", async () => {
    const thrown = harness(unavailable(400));
    await expect(thrown.parts()).rejects.toThrow("high demand");
    expect(thrown.base.doStreamCalls).toHaveLength(1);

    const other = { type: "error", error: { message: "Rate limit reached", type: "rate_limit_error", statusCode: 429 } };
    const streamed = harness(failingReply([], other), answer());
    expect((await streamed.parts()).find((part) => part.type === "error")).toEqual(other);
    expect(streamed.base.doStreamCalls).toHaveLength(1);
  });

  it("does not retry after the caller aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { base, model } = harness(thrownRejection(), answer());
    await expect(model.doStream({ prompt, abortSignal: controller.signal } as Parameters<typeof model.doStream>[0])).rejects.toThrow("Tool call validation failed");
    expect(base.doStreamCalls).toHaveLength(1);
  });

  it("still waits out a later rate limit after a validation retry", async () => {
    const { base, sleep, parts, model } = harness(answer(), thrownRejection(), rateLimit({ "retry-after": "2" }), answer());
    await model.doStream({ prompt } as Parameters<typeof model.doStream>[0]);
    expect(types(await parts())).toContain("text-delta");
    expect(base.doStreamCalls).toHaveLength(4);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(2000, undefined);
  });

  it("in a tool loop, a rejected step 2 is asked again and the answer arrives", async () => {
    const { base, model } = harness(
      reply([toolCall], "tool-calls"),
      failingReply([]),
      answer()
    );
    const result = streamText({
      model,
      prompt: "go",
      tools: {
        search_code: tool({ description: "search", inputSchema: z.object({ context: z.string() }), execute: async () => "found" }),
      },
      stopWhen: isStepCount(3),
      maxRetries: 0,
    });
    expect(await result.text).toBe("done");
    expect(base.doStreamCalls).toHaveLength(3);
    expect(base.doStreamCalls[2].prompt.at(-1)).toEqual(note());
    expect(base.doStreamCalls[1].prompt.at(-1)).not.toEqual(note());
  });
});

describe("a provider that never starts answering", () => {
  const never: Call = () => new Promise(() => undefined);

  it("fails with a TimeoutError once the response has not started in time, so failover moves on", async () => {
    const middleware = retryLaterSteps({ startTimeoutMs: 20 });
    const error = await run(middleware, never).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "TimeoutError" });
    expect(isFailoverError(error)).toBe(true);
  });

  it("leaves a response that starts in time alone", async () => {
    const middleware = retryLaterSteps({ startTimeoutMs: 50 });
    await expect(run(middleware, async () => ({ stream: "ok" }))).resolves.toEqual({ stream: "ok" });
  });

  it("cancels a response that arrives after the timeout, so no connection is left open", async () => {
    const cancel = vi.fn();
    let finish: (value: { stream: { cancel: () => void } }) => void = () => undefined;
    const late = () => new Promise<{ stream: { cancel: () => void } }>((resolve) => (finish = resolve));
    const middleware = retryLaterSteps({ startTimeoutMs: 10 });
    await (middleware.wrapStream as unknown as (o: unknown) => Promise<unknown>)({ doStream: late, params: {} }).catch(() => undefined);
    finish({ stream: { cancel } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(cancel).toHaveBeenCalled();
  });

  it("does not time out when no limit is given", async () => {
    const middleware = retryLaterSteps();
    const slow: Call = () => new Promise((resolve) => setTimeout(() => resolve({ stream: "slow" }), 30));
    await expect(run(middleware, slow)).resolves.toEqual({ stream: "slow" });
  });
});
