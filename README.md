# @iksnerd/chat-router

Model router, provider failover, step retry and tool-result caps for AI SDK chat apps. Private; ships TypeScript source (use `transpilePackages` in Next).

```ts
import { createRouter } from "@iksnerd/chat-router";

const router = createRouter({
  providers: {
    google: { isConfigured: () => Boolean(key), create: () => createGoogleGenerativeAI({ apiKey: key }) },
  },
  models: [{ id: "gemini-3.8-flash", provider: "google", size: "medium" }] as const,
});

router.resolveChain("auto", "medium", { toolTurn: true });
```

Model ids are typed by each provider's own `languageModel()`. The package never reads env or files: providers are injected.

| Import | Holds |
|---|---|
| `@iksnerd/chat-router` | `createRouter`, `SIZES`, `AUTO_MODEL_ID`, `logUsage`, `ModelNotAvailableError` |
| `/failover` | `streamWithFailover`, `isFailoverError`, `providerBreaker` |
| `/retry` | `retryLaterSteps`, `userFacingModelError` |
| `/tools` | `capToolResults`, `stubOldToolResults`, `toolsForModel` |

`ai` is a peer dependency. Gate: `npm run check`. Pin consumers to an exact tag.
