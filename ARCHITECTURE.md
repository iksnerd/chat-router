# Architecture

For contributors. What changes slowly is here; the code is the source for the rest.

## Shape

The package holds mechanism and no policy. An app brings the catalog, the keys and the settings, and the package decides order and handles failure. Nothing here reads `process.env`, a file or a global.

## Code map

| File | Role |
|---|---|
| `src/router.ts` | `createRouter`: resolves ids, builds the chain, orders by size and tokens a minute |
| `src/failover.ts` | `isFailoverError`, `streamWithFailover`, first-chunk timeouts |
| `src/provider-health.ts` | One cockatiel circuit breaker per provider name |
| `src/step-retry.ts` | `retryLaterSteps` middleware, wait hints, rejected-tool-call retry |
| `src/error-message.ts` | The text a user sees when a stream fails |
| `src/tool-result-cap.ts` | Result cap and old-result stubs |
| `src/tool-budget.ts` | The lean tool set for a limited model |
| `src/index.ts`, `*-entry.ts` | The four import paths (see `package.json` `exports`) |

## Rules that hold across the code

- **Injected, never read.** Providers arrive as `{ isConfigured, create }`. The router calls `isConfigured` at most once per provider per resolve and calls `create` only for a provider it uses. So a key file is read once per resolve without a shared cache inside the package.
- **Failover before output only.** A model that has produced output cannot be replaced, so later steps retry the same model (`step-retry.ts`) and never switch.
- **Only failover errors count.** A 400 would fail on every provider, so it never opens a circuit and never causes a switch (`isFailoverError`).
- **The requested model is always first.** Even with no key, so its error is the one the user sees.
- **Rows are typed by the SDK.** `ModelRow` takes a row's `id` type from its provider's `languageModel()`. Do not replace it with `string`.
- **Source is checked as the app compiles it.** `tsconfig.json` covers `src/` with `noUncheckedIndexedAccess`. `tsconfig.test.json` relaxes that for tests only.
- **Modules do not import each other across concerns.** `error-message` uses `step-retry`, and `provider-health` uses `failover`. Nothing else crosses.

## Tests

Router tests use a fixture catalog with real AI SDK providers and fake keys. Type-level checks are in `tests/router.types.test.ts` and run under `tsc`, not `vitest`. Failover and retry tests use the SDK's mock models.
