# @iksnerd/chat-router

Model router, provider failover, step retry and tool-result caps for chat apps built on the Vercel AI SDK.

[Router reference](docs/router.md) · [Failover and retry](docs/failover-and-retry.md) · [Tool caps](docs/tools.md) · [Installing](docs/consuming.md) · [Architecture](ARCHITECTURE.md)

Free-tier model APIs fail in ways a chat has to survive: rate limits, 503s, and requests that queue for a minute and never answer. This package chooses a model from a catalog, builds a fallback list across providers, and handles each failure at the point where the AI SDK exposes it. It is the mechanism two chat apps share. The model table, API keys and environment variables stay in each app.

It ships TypeScript source that the consuming app compiles with its own bundler setup. It is installed from GitHub and is not on npm. The current release is `v0.2.0`; pin an exact tag, because the API can still change before 1.0.

## Quick start

Install it as a git dependency. [Installing](docs/consuming.md) covers the lockfile and the Next.js setting.

```sh
npm install "@iksnerd/chat-router@github:iksnerd/chat-router#v0.2.0"
```

Give the router your providers and a catalog, then ask for a chain:

```ts
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createRouter } from "@iksnerd/chat-router";

const keys = { google: process.env.GOOGLE_API_KEY, groq: process.env.GROQ_API_KEY };

const router = createRouter({
  providers: {
    google: { isConfigured: () => Boolean(keys.google), create: () => createGoogleGenerativeAI({ apiKey: keys.google }) },
    groq: { isConfigured: () => Boolean(keys.groq), create: () => createGroq({ apiKey: keys.groq }) },
  },
  models: [
    { id: "gemini-3.8-flash", provider: "google", size: "medium" },
    { id: "openai/gpt-oss-120b", provider: "groq", size: "large", tpm: 8000 },
  ] as const,
  defaultModel: "gemini-3.8-flash",
});

const chain = router.resolveChain("gemini-3.8-flash");
console.log(chain.map((entry) => `${entry.provider}:${entry.id}`));
```

With both keys set, this prints:

```text
[ 'google:gemini-3.8-flash', 'groq:openai/gpt-oss-120b' ]
```

The requested model comes first. After it comes one model per other configured provider, the one nearest in size. Each entry also holds `model`, a ready AI SDK language model. Pass the chain to `streamWithFailover` to try the entries in order ([Failover and retry](docs/failover-and-retry.md)).

## What is in it

| Import | Holds |
|---|---|
| `@iksnerd/chat-router` | `createRouter`, `SIZES`, `AUTO_MODEL_ID`, `logUsage`, `ModelNotAvailableError`, `RouterConfigError` |
| `@iksnerd/chat-router/failover` | `streamWithFailover`, `isFailoverError`, `providerBreaker`, the first-chunk timeouts |
| `@iksnerd/chat-router/retry` | `retryLaterSteps`, `retryAfterMs`, `userFacingModelError` |
| `@iksnerd/chat-router/tools` | `capToolResults`, `stubOldToolResults`, `toolsForModel` |

The subpaths keep `cockatiel` out of a client bundle that imports only the root.

## When not to use it

- You use one provider. Call the AI SDK directly; there is nothing to fail over to.
- You want routing by price or latency. Model size is set by hand in the catalog, and nothing here measures either.
- You run several server instances and need them to share state. Circuit breakers live in memory, per process.

## Development

```sh
npm install
npm run check   # tsc for src and tests, then vitest
```

`src/` is checked with `noUncheckedIndexedAccess` on, because apps compile this source under their own settings. Router tests build real AI SDK providers with fake keys. Failover and retry tests use the SDK's mock models.

## License

MIT. See [LICENSE](LICENSE).
