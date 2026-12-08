# Failover and retry

[← Back to the README](../README.md)

A chat request can fail at four points. Each has its own tool, because the right move differs.

| Point | What happens | Tool |
|---|---|---|
| Before the model sends anything | Try the next provider | `streamWithFailover` |
| A provider keeps failing | Stop calling it for a while | `providerBreaker` |
| Later step of a tool loop | Wait and ask the same model again | `retryLaterSteps` |
| The user must be told | Say what happened, with a wait time for a rate limit | `userFacingModelError` |

Failover is only safe before a model produces output. After that, its partial answer and tool results would be lost. So a later step cannot fail over, and `retryLaterSteps` exists for that case.

All imports on this page come from `@iksnerd/chat-router/failover` or `@iksnerd/chat-router/retry`.

## Wiring

This is the shape the apps use. It is a sketch and is not run as written.

```ts
import { firstChunkTimeoutMs, providerBreaker, streamWithFailover } from "@iksnerd/chat-router/failover";
import { retryLaterSteps, userFacingModelError } from "@iksnerd/chat-router/retry";

const chain = router.resolveChain(requested, size, { toolTurn });

const started = await streamWithFailover(
  chain,
  (candidate) => {
    const isLast = candidate === chain.at(-1);
    const result = streamText({
      model: wrapLanguageModel({
        model: candidate.model,
        middleware: retryLaterSteps({ startTimeoutMs: firstChunkTimeoutMs(isLast) }),
      }),
      timeout: { firstChunkMs: firstChunkTimeoutMs(isLast) },
      maxRetries: isLast ? undefined : 0,
      // messages, tools, and the rest of your call
    });
    return { stream: result.fullStream }; // streamWithFailover needs an object with a `stream`
  },
  {
    signal: request.signal,
    guard: (candidate, run) => providerBreaker(candidate.provider).execute(run),
  },
);

// started.candidate is the model that answered. started.stream is its stream.
// started.skipped lists the candidates that failed or were refused, each with its error.
```

Set `maxRetries: 0` on every candidate except the last. Without it, the SDK retries inside the call before failover starts. `retryLaterSteps` then counts those SDK retries as later steps, so a failing first step burns the SDK backoff plus extra waits before the next provider is tried.

Create one `retryLaterSteps` middleware per attempt. It counts that attempt's model calls, so a shared one would treat the second candidate's first call as a later step.

## `streamWithFailover`

`streamWithFailover(candidates, start, { signal?, guard? })` starts each candidate in order and reads its stream up to the first part that is not bookkeeping. If that part is a failover error, it moves on. The last candidate is never skipped. An aborted signal and an error that is not a failover error also commit to the current candidate, and its error part reaches your normal error handling.

`candidates` is any array of objects with a string `id`. A `resolveChain` result fits.

A provider failure usually arrives as an `error` part in the stream, not as a thrown error. That is why the function reads the stream before it commits.

### What counts as a failover error

`isFailoverError(error)` is true for:

- HTTP 401, 403, 404, 408, 429 and anything 500 or above, on the error, its `cause`, its `lastError` or any of its `errors`.
- `LoadAPIKeyError`, which means this provider has no key.
- Network failures: `fetch failed`, and the codes `ECONNRESET`, `ECONNREFUSED` and `ETIMEDOUT`.
- `TimeoutError`, and a stream that finished with `finishReason: "error"` before any output.

It is false for 400, 413 and 422, because every provider would reject the same bad request. It is false for `AbortError`, because the caller cancelled. It is false for anything unknown, so a real bug is not hidden behind a retry.

### Timeouts

A model that can still fail over gets `FIRST_CHUNK_TIMEOUT_MS` (8 s) to send its first chunk. The last model gets `LAST_FIRST_CHUNK_TIMEOUT_MS` (20 s). `firstChunkTimeoutMs(isLast)` picks one. A timeout is a failover error, and it counts toward the provider's circuit.

## `providerBreaker`

`providerBreaker(name)` returns a cockatiel circuit breaker for that provider name. Two failover errors in a row open it. While it is open, `execute` throws without calling the provider, and `streamWithFailover` skips that candidate. After 60 s (`PROVIDER_COOLDOWN_MS`) one request is let through. A success closes the circuit.

Only failover errors count, so a bad request never opens a circuit. State is in memory and per process. A restart or a second instance starts clean. `resetProviderHealth()` clears it, for tests.

## `retryLaterSteps`

`retryLaterSteps({ sleep?, log?, startTimeoutMs? })` returns a language model middleware. It leaves the first call of an attempt alone and acts on later calls:

- **Transient errors.** A later call that fails with a retryable `APICallError` waits and asks the same model again, up to `MAX_STEP_RETRIES` (2) times. The wait is the provider's hint when there is one, and the SDK's 2 s then 4 s backoff when there is not.
- **Wait caps.** A wait above its cap is not taken. The cap is `MAX_RATE_LIMIT_WAIT_MS` (45 s) for a 429 and `MAX_STEP_RETRY_WAIT_MS` (10 s) for anything else. A longer wait means a quota, not a burst.
- **Rejected tool calls.** A provider can reject a tool call that does not match the schema, with "tool call validation failed". The middleware asks that step again once, on the same model, with the provider's message added as a user note. It does this on any step, the first included, and only while nothing but reasoning has been shown to the user.
- **A silent provider.** With `startTimeoutMs`, each model call is raced against a timer and fails with a `TimeoutError` that failover understands. The SDK's own `firstChunkMs` does not cover a provider that holds the HTTP response itself.

`retryAfterMs(error)` reads how long a provider asked you to wait. It takes the longest of the `retry-after` hints, the "try again in 2.6s" text and the `x-ratelimit-reset-*` headers, because Groq's hint alone can be too short. When the message names TPM or RPM, only that limit's header counts.

## `userFacingModelError`

`userFacingModelError(error)` returns the text to show the user. For a 429 it says how long to wait, or "a moment" when the wait is unknown. For anything else it returns `GENERIC_MODEL_ERROR`. It never includes the raw provider message.
