import { APICallError, LoadAPIKeyError } from "ai";

/**
 * How long a model may stay silent before the next provider is tried. A model that may still fail over gets a
 * short wait. The last one gets a longer wait, not none: a provider that queues for minutes would otherwise
 * hold the chat open with no reply, and the host's `maxDuration` would end it anyway. A timeout is a failover
 * error, so it also counts toward opening that provider's circuit.
 */
export const FIRST_CHUNK_TIMEOUT_MS = 8_000;
export const LAST_FIRST_CHUNK_TIMEOUT_MS = 20_000;

export const firstChunkTimeoutMs = (isLast: boolean): number => (isLast ? LAST_FIRST_CHUNK_TIMEOUT_MS : FIRST_CHUNK_TIMEOUT_MS);

/** Parts `streamText` emits before the model produces anything; a failover after them is invisible. */
const BOOKKEEPING_PART_TYPES: ReadonlySet<string> = new Set(["start", "start-step", "steering-message", "ping"]);

const FAILOVER_STATUS_CODES: ReadonlySet<number> = new Set([401, 403, 404, 408, 429]);
const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"]);

/** Name of the error standing in for a stream that finished with `finishReason: "error"` and no error part. */
const FINISH_ERROR_NAME = "FinishReasonError";

function isFailoverStatus(status: unknown): boolean {
  return typeof status === "number" && (status >= 500 || FAILOVER_STATUS_CODES.has(status));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * True when another provider could succeed where this one failed:
 * - HTTP 404, 408, 429, 401, 403 and >= 500 (model id withdrawn by the provider, timeout, rate limit
 *   or quota, bad key, outage), read from
 *   `statusCode` or `status`, on the error itself, its `cause`, its `lastError` and each of `errors`
 *   (AI SDK `RetryError` wraps the real `APICallError`).
 * - `LoadAPIKeyError`: this provider has no key configured.
 * - Network failures: `TypeError("fetch failed")` and ECONNRESET, ECONNREFUSED, ETIMEDOUT codes.
 * - `TimeoutError` (a `timeout.firstChunkMs` expiry), matched by name.
 * - A stream that finished with `finishReason: "error"` before any output and no error part. Provider
 *   errors that end this way are usually transient, so another provider may succeed.
 *
 * False for 400, 413 and 422 (the request is bad, every provider rejects it), AbortError (the caller
 * cancelled, retrying would ignore that) and anything unknown (do not hide real bugs behind a retry).
 */
export function isFailoverError(error: unknown, depth = 0): boolean {
  if (!isRecord(error) || depth > 3) return false;
  if (LoadAPIKeyError.isInstance(error)) return true;
  if (error.name === "AbortError") return false;
  if (error.name === "TimeoutError" || error.name === FINISH_ERROR_NAME) return true;
  const status = APICallError.isInstance(error) ? error.statusCode : (error.statusCode ?? error.status);
  if (isFailoverStatus(status)) return true;
  if (typeof error.code === "string" && NETWORK_ERROR_CODES.has(error.code)) return true;
  if (error instanceof TypeError && error.message === "fetch failed") return true;
  const nested = [error.cause, error.lastError, ...(Array.isArray(error.errors) ? error.errors : [])];
  return nested.some((inner) => isFailoverError(inner, depth + 1));
}

type StartedStream<P> = { stream: ReadableStream<P> };

/**
 * Wraps one attempt for a candidate, for a circuit breaker: `run` throws the attempt's error when it is a
 * failover error and returns otherwise. The guard may refuse to call `run` at all.
 */
export type Guard<C> = <T>(candidate: C, run: () => Promise<T>) => Promise<T>;

const guarded = <C, T>(guard: Guard<C> | undefined, candidate: C, run: () => Promise<T>): Promise<T> =>
  guard ? guard(candidate, run) : run();

type Attempt<P> =
  | { outcome: "committed"; reader: ReadableStreamDefaultReader<P>; buffer: P[]; isDone: boolean }
  | { outcome: "failed"; error: unknown; reader?: ReadableStreamDefaultReader<P>; buffer: P[]; isDone: boolean; isReadError: boolean };

/**
 * `streamText` reports a timeout or an abort as an `abort` part whose `reason` is the serialized
 * reason, `"<name>: <message>"`, not as an `error` part. Rebuild the name so callers can classify it.
 */
function errorFromAbortReason(reason: unknown): { name: string; message: string } {
  const text = typeof reason === "string" ? reason : "";
  const separator = text.indexOf(": ");
  return separator === -1 ? { name: "AbortError", message: text } : { name: text.slice(0, separator), message: text.slice(separator + 2) };
}

async function probe<P extends { type: string }, C>(
  candidate: C,
  start: (candidate: C) => StartedStream<P> | PromiseLike<StartedStream<P>>,
): Promise<Attempt<P>> {
  let reader: ReadableStreamDefaultReader<P>;
  try {
    reader = (await start(candidate)).stream.getReader();
  } catch (error) {
    return { outcome: "failed", error, buffer: [], isDone: true, isReadError: false };
  }
  const buffer: P[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { outcome: "committed", reader, buffer, isDone: true };
      buffer.push(value);
      if (BOOKKEEPING_PART_TYPES.has(value.type)) continue;
      if (value.type === "error") {
        return { outcome: "failed", error: (value as { error?: unknown }).error, reader, buffer, isDone: false, isReadError: false };
      }
      if (value.type === "abort") {
        return { outcome: "failed", error: errorFromAbortReason((value as { reason?: unknown }).reason), reader, buffer, isDone: false, isReadError: false };
      }
      if ((value.type === "finish" || value.type === "finish-step") && (value as { finishReason?: unknown }).finishReason === "error") {
        const error = { name: FINISH_ERROR_NAME, message: "The stream finished with finishReason error before any output" };
        return { outcome: "failed", error, reader, buffer, isDone: false, isReadError: false };
      }
      return { outcome: "committed", reader, buffer, isDone: false };
    }
  } catch (error) {
    return { outcome: "failed", error, reader, buffer, isDone: true, isReadError: true };
  }
}

function replay<P>(
  reader: ReadableStreamDefaultReader<P> | undefined,
  buffer: P[],
  isDone: boolean,
  readError: { error: unknown } | undefined,
): ReadableStream<P> {
  const pending = [...buffer];
  return new ReadableStream<P>({
    async pull(controller) {
      if (pending.length > 0) {
        controller.enqueue(pending.shift() as P);
        return;
      }
      if (readError) {
        controller.error(readError.error);
        return;
      }
      if (isDone || !reader) {
        controller.close();
        return;
      }
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader?.cancel(reason),
  });
}

/**
 * Starts candidates in order until one produces model output. A provider failure arrives as an
 * `error` part, not a throw, so each stream is read up to its first non-bookkeeping part. Failing
 * over is only safe before that point. The last candidate, a non-failover error and an aborted
 * signal commit instead, with the error part replayed for the caller's normal error handling.
 */
export async function streamWithFailover<P extends { type: string }, C extends { id: string }>(
  candidates: readonly C[],
  start: (candidate: C) => StartedStream<P> | PromiseLike<StartedStream<P>>,
  options: { signal?: AbortSignal; guard?: Guard<C> } = {},
): Promise<{ candidate: C; stream: ReadableStream<P>; skipped: { candidate: C; error: unknown }[] }> {
  if (candidates.length === 0) throw new Error("streamWithFailover needs at least one candidate");
  const skipped: { candidate: C; error: unknown }[] = [];
  for (const [index, candidate] of candidates.entries()) {
    const isLast = index === candidates.length - 1;
    const seen: { attempt?: Attempt<P> } = {};
    try {
      await guarded(options.guard, candidate, async () => {
        const result = await probe(candidate, start);
        seen.attempt = result;
        // A failover error is thrown so the guard counts it; the attempt is kept in `seen` for the code below.
        if (result.outcome === "failed" && isFailoverError(result.error)) throw result.error;
      });
    } catch (error) {
      if (!seen.attempt) {
        // The guard refused before the provider was called (an open circuit). Skip it, unless nothing else is left.
        if (!isLast && !options.signal?.aborted) {
          skipped.push({ candidate, error });
          continue;
        }
        seen.attempt = await probe(candidate, start);
      }
    }
    const attempt = seen.attempt as Attempt<P>;
    if (attempt.outcome === "failed" && isFailoverError(attempt.error) && !isLast && !options.signal?.aborted) {
      // The stream already failed; a cancel that also fails adds nothing, and the failure is recorded below.
      await attempt.reader?.cancel(attempt.error).catch(() => undefined);
      skipped.push({ candidate, error: attempt.error });
      continue;
    }
    if (attempt.outcome === "failed" && !attempt.reader && attempt.buffer.length === 0) throw attempt.error;
    const readError = attempt.outcome === "failed" && attempt.isReadError ? { error: attempt.error } : undefined;
    return { candidate, stream: replay(attempt.reader, attempt.buffer, attempt.isDone, readError), skipped };
  }
  throw new Error("unreachable");
}
