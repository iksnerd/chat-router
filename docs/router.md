# Router reference

[← Back to the README](../README.md)

`createRouter(config)` returns an object that turns a requested model id into an ordered list of models to try. It never reads `process.env` or a file. The app passes in everything it needs.

## Config

| Field | Type | Meaning |
|---|---|---|
| `providers` | `Record<name, { isConfigured, create }>` | `isConfigured()` says whether the provider has a key. `create()` builds the AI SDK provider. |
| `models` | `readonly` array of rows | The catalog, in picker order. |
| `order` | provider names | Provider order when nothing else ranks them. Default: the keys of `providers`. |
| `defaultModel` | a catalog id | Where a new chat starts, when that model is available. |
| `hostDefault` | `() => string \| undefined` | The host's own default. It wins over `defaultModel` when it names an available model. |
| `hostEnabled` | `() => ReadonlySet<string> \| null` | The ids the host allows, or `null` for no limit. |
| `toolTurnMinTpm` | number | Tokens a minute a tool loop needs. Default 12,000. |
| `middleware` | `LanguageModelMiddleware[]` | Applied to every model, in order. |
| `onLowTpm` | `(id, tpm) => void` | Called when a tool turn starts on a model below `toolTurnMinTpm` and the app has no lean tool set. Default: `console.warn`. |

A catalog row has `id`, `provider`, `size` (`"small"`, `"medium"` or `"large"`) and an optional `tpm`. Any other field you add to a row is kept and returned in `router.models`.

Declare the catalog with `as const`. The router then knows the exact ids.

## Types come from the SDK

A row's `id` is typed by its provider. A Google row accepts what `createGoogleGenerativeAI().languageModel()` accepts, and a Groq row accepts the Groq ids. A row whose `provider` is not a key of `providers` is a type error. So is a `defaultModel` that is not in the catalog. `tests/router.types.test.ts` checks both.

## What the router returns

| Member | Returns |
|---|---|
| `resolveChain(requested?, size?, options?)` | `{ id, provider, model }[]`, the models to try in order. `size` defaults to `"medium"`. `options` is `{ toolTurn?, hasLeanTools? }`. |
| `resolveModel(requested?)` | One `{ id, provider, model }`. With no id, the default model. |
| `availableIds()` | Ids whose provider has a key and that the host allows, in catalog order. |
| `defaultModelId()` | The id a new chat starts on. |
| `isAllowedModel(id)` | True for a catalog id. A provider-prefixed id such as `google:gemini-3.8-flash` is not one. |
| `isRequestableModel(id)` | `isAllowedModel` or `"auto"`. |
| `isLowTpm(id)` | True when the row's `tpm` is below `toolTurnMinTpm`. A row with no `tpm` is never low. |
| `models`, `ids`, `AUTO_MODEL_ID` | The catalog, its ids, and the string `"auto"`. |

`resolveModel` throws `ModelNotAvailableError` for an id that is not in the catalog. The message names the id, cut to 64 characters.

## How `resolveChain` orders the list

1. **A named model.** The requested model is first, even when its provider has no key. The error then comes from that model, and failover moves on. A request for a model the host disabled is answered by the default model.
2. **One model per other provider.** Each other configured provider adds one row, chosen by size against the first model. A row at or below that size beats a larger row, even when the larger row is closer, so a failover does not cost more. Among those rows, the nearest wins.
3. **`"auto"`.** There is no first model. Each configured provider contributes its row nearest `size`, and the closest comes first. Ties keep provider order. With no configured provider, the default model answers.
4. **Tool turns.** With `toolTurn: true`, rows below `toolTurnMinTpm` move to the end. A model the user asked for stays first. If a low-tpm row is still first and `hasLeanTools` is false, `onLowTpm` is called once.

The router asks each provider `isConfigured` at most once per call, so a key file is read once per request.

Example, with the catalog from the README and both keys set. Asking for `"auto"` at size `"large"` on a tool turn puts the 8,000 tpm Groq row last:

```text
router.resolveChain("auto", "large", { toolTurn: true, hasLeanTools: true })
-> ["google:gemini-3.8-flash", "groq:openai/gpt-oss-120b"]
```

## Host settings

`hostEnabled` is how an app lets an operator narrow the picker, for example with an environment variable. Ids the catalog does not know are dropped. If none is known, the restriction is ignored, so a typo never empties the picker. `availableIds()` also ignores the restriction when it would leave no model with a key.

## Other exports

`logUsage` is a middleware that logs input and output tokens when a stream finishes. It is off unless you put it in `middleware`. The types `ModelRow`, `ProviderConfig`, `RouterConfig`, `RegistryProvider`, `ModelIdOf` and `Size` are exported for apps that wrap the router.
