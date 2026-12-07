# Tool caps

[← Back to the README](../README.md)

A tool loop sends every earlier tool result again on each step. On a free tier with a tokens-a-minute limit, one large result can use the whole allowance by step 2. These helpers keep that down. Import them from `@iksnerd/chat-router/tools`.

## `capToolResults(tools)`

Returns a copy of `tools` in which the model reads at most `MAX_TOOL_RESULT_CHARS` (6,000) characters of each result. A longer text is cut at the last line break and ends with a marker that gives the shown and total character counts and tells the model to ask for a narrower query.

The cap acts in `toModelOutput`. The tool's own output, and what your UI shows, stays complete. A tool without `toModelOutput` is left alone.

## `stubOldToolResults(messages, keepFirstMessages)`

Replaces the tool results in all but the latest tool message with a one-line stub, such as `[earlier tool result omitted: 4,210 characters]`. Use it on the messages for a later step.

`keepFirstMessages` is the number of leading messages that came with the request. They are earlier turns, so they are never stubbed. A result no longer than its stub, and a stub itself, stay as they are.

## `toolsForModel(tools, leanTools, limited)`

Every tool schema is sent again on each step. For a model that cannot carry the full set, this returns only the tools named in `leanTools`. `limited` is usually `router.isLowTpm(id)`.

It returns `tools` itself when `leanTools` is empty, when `limited` is false, or when no name in `leanTools` matches a tool, so the chat never ends up with no tools. The input is not changed.
