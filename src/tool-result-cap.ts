import type { ModelMessage, ToolResultPart, ToolSet } from "ai";

type ToolResultOutput = ToolResultPart["output"];

/**
 * Most characters of one tool result the model sees. A search with many hits can return 20,000
 * characters (about 5,000 tokens), and every later step of the tool loop sends it again, which is
 * enough to exceed a free tier's tokens-per-minute limit on step 2. The UI keeps the full result.
 */
export const MAX_TOOL_RESULT_CHARS = 6000;

const OMITTED_PREFIX = "[earlier tool result omitted: ";

const formatCount = (count: number) => count.toLocaleString("en-US");

/** `text` cut to at most `maxChars`, at the last line break when there is one, never inside a surrogate pair. */
function cutAtLine(text: string, maxChars: number): string {
  let cut = text.slice(0, maxChars);
  const lastBreak = cut.lastIndexOf("\n");
  if (lastBreak > 0) cut = cut.slice(0, lastBreak);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

function truncationMarker(shownChars: number, totalChars: number) {
  return `[truncated: ${formatCount(shownChars)} of ${formatCount(totalChars)} characters shown; ask for a narrower query]`;
}

function capText(text: string): string {
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  const shown = cutAtLine(text, MAX_TOOL_RESULT_CHARS);
  return `${shown}\n${truncationMarker(shown.length, text.length)}`;
}

/** A result as the model will read it, capped. Images and other files pass through; text parts share one budget. */
function capOutput(output: ToolResultOutput): ToolResultOutput {
  switch (output.type) {
    case "text":
    case "error-text":
      return { ...output, value: capText(output.value) };
    case "json":
    case "error-json": {
      const serialized = JSON.stringify(output.value) ?? "";
      if (serialized.length <= MAX_TOOL_RESULT_CHARS) return output;
      return { type: output.type === "json" ? "text" : "error-text", value: capText(serialized) };
    }
    case "content": {
      const totalChars = output.value.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0);
      if (totalChars <= MAX_TOOL_RESULT_CHARS) return output;
      let remaining = MAX_TOOL_RESULT_CHARS;
      let shownChars = 0;
      const value: typeof output.value = [];
      for (const part of output.value) {
        if (part.type !== "text") {
          value.push(part);
          continue;
        }
        if (remaining <= 0) continue;
        const kept = part.text.length <= remaining ? part.text : cutAtLine(part.text, remaining);
        value.push({ ...part, text: kept });
        shownChars += kept.length;
        remaining = part.text.length <= remaining ? remaining - kept.length : 0;
      }
      value.push({ type: "text", text: truncationMarker(shownChars, totalChars) });
      return { ...output, value };
    }
    default:
      return output;
  }
}

/**
 * Returns the tools with `toModelOutput` wrapped so the model reads at most MAX_TOOL_RESULT_CHARS of
 * each result. `toModelOutput` runs only where the SDK builds model messages, so the tool's own
 * output, and the part the UI shows, stays complete. A tool without `toModelOutput` is left alone.
 */
export function capToolResults(tools: ToolSet): ToolSet {
  const capped: ToolSet = {};
  for (const [name, tool] of Object.entries(tools)) {
    const original = tool.toModelOutput;
    capped[name] = original
      ? ({ ...tool, toModelOutput: async (options: Parameters<typeof original>[0]) => capOutput(await original(options)) } as typeof tool)
      : tool;
  }
  return capped;
}

function outputChars(output: ToolResultOutput): number {
  switch (output.type) {
    case "text":
    case "error-text":
      return output.value.length;
    case "json":
    case "error-json":
      return JSON.stringify(output.value)?.length ?? 0;
    case "content":
      return output.value.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0);
    default:
      return 0;
  }
}

/**
 * Replaces the tool results of all but the latest tool message with a one-line stub, for the messages
 * a tool loop sends on a later step. `keepFirstMessages` leaves the messages that came with the
 * request (earlier turns) alone: only results from this turn are dropped. A result no longer than
 * its stub, and a stub, stay as they are.
 */
export function stubOldToolResults(messages: ModelMessage[], keepFirstMessages: number): ModelMessage[] {
  const latestToolIndex = messages.findLastIndex((message) => message.role === "tool");
  return messages.map((message, index) => {
    if (message.role !== "tool" || index < keepFirstMessages || index === latestToolIndex) return message;
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== "tool-result") return part;
        const chars = outputChars(part.output);
        const stub = `${OMITTED_PREFIX}${formatCount(chars)} characters]`;
        const isStub = part.output.type === "text" && part.output.value.startsWith(OMITTED_PREFIX);
        if (isStub || chars <= stub.length) return part;
        return { ...part, output: { type: "text" as const, value: stub } };
      }),
    };
  });
}
