import { APICallError, type LanguageModelMiddleware } from "ai";

/**
 * Failover only works before a model has produced output: after that its tool results and partial
 * answer would be lost. A later step of a tool loop that hits a transient error therefore has one option,
 * to wait and ask the same model again. Two kinds were seen live: a rate limit (Groq's free tier caps GPT-OSS
 * 120B at 8000 tokens a minute, and step 2 of a pull-request review asks for more than is left) and an
 * overload (Gemini 3.8 Flash answered 503 "high demand" on step 2). Both arrive as a thrown `APICallError`
 * the SDK marks `isRetryable`; we turn the SDK's own retries off on every model but the last so a first-step
 * failure fails over at once, which leaves later steps with none.
 *
 * The first call of an attempt is not touched. A later call waits the provider's hint (retry-after header or
 * "try again in 2.6s" text, or the longer of that and the `x-ratelimit-reset-*` headers, because Groq's hint
 * can be too hopeful: it said 300 ms for a shortfall that cleared 24 s later) or, with none, the SDK's backoff
 * of 2 s then 4 s, and tries again, at most `MAX_STEP_RETRIES` times. A wait above its cap is not taken: that is
 * a quota, not a burst, and the host's `maxDuration` would end the turn anyway. The cap is
 * `MAX_RATE_LIMIT_WAIT_MS` for a 429, whose reset time is known and was seen at 24 s and 34.9 s, and
 * `MAX_STEP_RETRY_WAIT_MS` for anything else, so the end of the road is an error the user can retry.
 *
 * A provider that checks tool calls itself (Groq: GPT-OSS 120B sent `context: 3` where the schema says string) fails
 * the step with "tool call validation failed", and the reply dies because a later step cannot fail over. Models
 * usually fix a call once they see the exact error, so that step, the first included, is asked again once on the
 * same model with the provider's message appended as a user note. The error reaches us in two shapes: thrown by
 * `doStream` as an HTTP 400 `APICallError` (code `tool_use_failed`), or as an `error` part inside the stream.
 * Only the second needs care: the retry happens only while nothing but reasoning has been forwarded, since a retry
 * after visible output would repeat it.
 */
export const MAX_STEP_RETRY_WAIT_MS = 10_000;
export const MAX_RATE_LIMIT_WAIT_MS = 45_000;

/**
 * The SDK's `firstChunkMs` is counted from the start of the response stream, so a provider that holds the HTTP
 * response itself (a queued free-tier request: Gemini 3.8 Flash sent nothing for over 70 s) is never timed out,
 * and failover never starts. `startTimeoutMs` races each `doStream()` against a timer and fails with a
 * `TimeoutError`, which `isFailoverError` already treats as a reason to try the next provider. A response that
 * arrives after the timeout is cancelled so its connection is not left open.
 */
class StartTimeoutError extends Error {
  override name = "TimeoutError";
  constructor(ms: number) {
    super(`The provider sent no response within ${ms} ms`);
  }
}

function withStartTimeout<T extends { stream: { cancel?: () => unknown } }>(start: PromiseLike<T>, ms: number | undefined): Promise<T> {
  if (ms === undefined) return Promise.resolve(start);
  return new Promise<T>((resolve, reject) => {
    let isSettled = false;
    const timer = setTimeout(() => {
      isSettled = true;
      reject(new StartTimeoutError(ms));
    }, ms);
    start.then(
      (result) => {
        clearTimeout(timer);
        if (isSettled) void Promise.resolve(result.stream.cancel?.()).catch(() => undefined);
        else resolve(result);
      },
      (error: unknown) => {
        clearTimeout(timer);
        if (!isSettled) reject(error);
      }
    );
  });
}
export const MAX_STEP_RETRIES = 2;
const BACKOFF_START_MS = 2_000;

const MESSAGE_WAIT = /try again in (\d+(?:\.\d+)?)\s*(ms|s)\b/i;

const RESET_HEADERS = ["x-ratelimit-reset-tokens", "x-ratelimit-reset-requests"];

/**
 * Groq sends both resets on every 429, and the requests window can be minutes away while a tokens a minute limit
 * clears in seconds. When the message names the limit that was hit (TPM or RPM), only its header counts.
 */
function resetHeadersFor(error: APICallError): string[] {
  if (/\bTPM\b|tokens per/i.test(error.message)) return [RESET_HEADERS[0]!];
  if (/\bRPM\b|requests per/i.test(error.message)) return [RESET_HEADERS[1]!];
  return RESET_HEADERS;
}
const DURATION = /^(?:\d+(?:\.\d+)?(?:ms|m|s))+$/;
const DURATION_PART = /(\d+(?:\.\d+)?)(ms|m|s)/g;
const UNIT_MS = { ms: 1, s: 1000, m: 60_000 };

/** Groq's reset headers: "24.5s", "300ms", "1m2.5s", "2m", or plain seconds. Undefined when unreadable. */
function durationMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const seconds = Number(value);
  if (value.trim() !== "" && Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  if (!DURATION.test(value)) return undefined;
  let total = 0;
  for (const [, amount, unit] of value.matchAll(DURATION_PART)) total += Number(amount) * UNIT_MS[unit as keyof typeof UNIT_MS];
  return Math.ceil(total);
}

function hintedWaitMs(error: APICallError): number | undefined {
  const headers = error.responseHeaders ?? {};
  const ms = Number(headers["retry-after-ms"]);
  if (headers["retry-after-ms"] !== undefined && Number.isFinite(ms) && ms >= 0) return Math.ceil(ms);
  const seconds = Number(headers["retry-after"]);
  if (headers["retry-after"] !== undefined && Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const match = MESSAGE_WAIT.exec(error.message);
  if (!match) return undefined;
  return Math.ceil(Number(match[1]) * (match[2]!.toLowerCase() === "ms" ? 1 : 1000));
}

/**
 * How long a provider asked us to wait, or undefined when it did not say or this is not an API error. Groq's hint
 * can understate a rate limit, so the longest of the hint and the rate limit reset headers is used.
 */
export function retryAfterMs(error: unknown): number | undefined {
  if (!APICallError.isInstance(error)) return undefined;
  const waits = [hintedWaitMs(error), ...resetHeadersFor(error).map((name) => durationMs(error.responseHeaders?.[name]))].filter(
    (wait): wait is number => wait !== undefined
  );
  return waits.length > 0 ? Math.max(...waits) : undefined;
}

/** The wait before retry number `retry` (0 for the first), or undefined when the error is not worth retrying. */
export function retryDelayMs(error: unknown, retry: number): number | undefined {
  if (!APICallError.isInstance(error) || !error.isRetryable) return undefined;
  return retryAfterMs(error) ?? BACKOFF_START_MS * 2 ** retry;
}

const TOOL_CALL_REJECTED = /tool call validation failed/i;
const MAX_REJECTION_CHARS = 400;

/** The provider's message when `error` (a thrown `APICallError` or a stream `error` part) is a rejected tool call. */
function toolCallRejection(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { message, code, data, responseBody } = error as {
    message?: unknown;
    code?: unknown;
    data?: { error?: { code?: unknown } };
    responseBody?: unknown;
  };
  if (typeof message !== "string") return undefined;
  const isRejected =
    TOOL_CALL_REJECTED.test(message) ||
    code === "tool_use_failed" ||
    data?.error?.code === "tool_use_failed" ||
    (typeof responseBody === "string" && responseBody.includes('"tool_use_failed"'));
  return isRejected ? message : undefined;
}

type WrapStream = NonNullable<LanguageModelMiddleware["wrapStream"]>;
type StreamResult = Awaited<ReturnType<WrapStream>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;
type StreamParams = Parameters<WrapStream>[0]["params"];

const withRejectionNote = (params: StreamParams, rejection: string): StreamParams => ({
  ...params,
  prompt: [
    ...params.prompt,
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `Your last tool call was rejected: ${rejection.slice(0, MAX_REJECTION_CHARS)}. Call the tool again with arguments that match its schema.`,
        },
      ],
    },
  ],
});

/** Parts that say nothing the user sees, so a retry after them repeats no output. */
const SILENT_PART_TYPES = new Set(["stream-start", "response-metadata", "raw", "ping", "reasoning-start", "reasoning-delta", "reasoning-end"]);
const REASONING_PART_TYPES = new Set(["reasoning-start", "reasoning-delta", "reasoning-end"]);

/**
 * Forwards `stream` live. A rejected-tool-call `error` part that arrives before any output is dropped, the open
 * reasoning blocks are closed, and the stream `restart` returns takes over, with its reasoning ids prefixed so
 * they do not collide with the first attempt's and its second `stream-start` left out.
 */
function retryRejectedToolCall(
  stream: StreamResult["stream"],
  restart: (rejection: string) => Promise<StreamResult["stream"]>,
  signal?: AbortSignal
): StreamResult["stream"] {
  let reader = stream.getReader();
  let hasOutput = false;
  let isRestarted = false;
  const openReasoning = new Set<string>();
  return new ReadableStream<StreamPart>({
    async pull(controller) {
      for (;;) {
        const { done, value: part } = await reader.read();
        if (done) return controller.close();
        const rejection = part.type === "error" && !hasOutput && !isRestarted && !signal?.aborted ? toolCallRejection(part.error) : undefined;
        if (rejection !== undefined) {
          isRestarted = true;
          await reader.cancel().catch(() => undefined);
          for (const id of openReasoning) controller.enqueue({ type: "reasoning-end", id });
          reader = (await restart(rejection)).getReader();
          continue;
        }
        if (isRestarted && part.type === "stream-start") continue;
        if (part.type === "reasoning-start") openReasoning.add(part.id);
        if (part.type === "reasoning-end") openReasoning.delete(part.id);
        if (!SILENT_PART_TYPES.has(part.type)) hasOutput = true;
        const isRestartedReasoning = isRestarted && REASONING_PART_TYPES.has(part.type);
        return controller.enqueue(isRestartedReasoning ? ({ ...part, id: `retry-${(part as { id: string }).id}` } as StreamPart) : part);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

const sleepFor = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });

/** One per attempt: it counts that attempt's model calls. */
export function retryLaterSteps(
  options: { sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; log?: (message: string) => void; startTimeoutMs?: number } = {}
): LanguageModelMiddleware {
  const sleep = options.sleep ?? sleepFor;
  const log = options.log ?? ((message: string) => console.warn(message));
  let calls = 0;
  return {
    wrapStream: async ({ doStream, params, model }) => {
      const isLater = calls++ > 0;
      const signal = params.abortSignal;
      const start = async (call: () => PromiseLike<StreamResult>): Promise<StreamResult> => {
        for (let retry = 0; ; retry++) {
          try {
            return await withStartTimeout(call(), options.startTimeoutMs);
          } catch (error) {
            const wait = isLater && retry < MAX_STEP_RETRIES ? retryDelayMs(error, retry) : undefined;
            const status = APICallError.isInstance(error) ? error.statusCode : undefined;
            const maxWait = status === 429 ? MAX_RATE_LIMIT_WAIT_MS : MAX_STEP_RETRY_WAIT_MS;
            if (wait === undefined || wait > maxWait || signal?.aborted) throw error;
            log(`chat: a later step got HTTP ${status}, waiting ${wait} ms and retrying (${retry + 1} of ${MAX_STEP_RETRIES})`);
            await sleep(wait, signal);
            if (signal?.aborted) throw error;
          }
        }
      };
      const restart = (rejection: string) => {
        log(`chat: ${model.modelId} rejected a tool call, retrying once with the error`);
        return start(() => model.doStream(withRejectionNote(params, rejection)));
      };
      let result: StreamResult;
      try {
        result = await start(doStream);
      } catch (error) {
        const rejection = toolCallRejection(error);
        if (rejection === undefined || signal?.aborted) throw error;
        return restart(rejection);
      }
      return { ...result, stream: retryRejectedToolCall(result.stream, async (rejection) => (await restart(rejection)).stream, signal) };
    },
  };
}
