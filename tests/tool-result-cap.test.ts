import type { ModelMessage, ToolSet } from "ai";
import { describe, expect, it } from "vitest";
import { MAX_TOOL_RESULT_CHARS, capToolResults, stubOldToolResults } from "../src/tool-result-cap";

type ModelOutput = Awaited<ReturnType<NonNullable<ToolSet[string]["toModelOutput"]>>>;

/** A tool whose `toModelOutput` returns `output`, as the MCP tools of `@ai-sdk/mcp` do. */
async function modelOutputOf(output: ModelOutput): Promise<ModelOutput> {
  const tools = capToolResults({ search_code: { inputSchema: {}, toModelOutput: () => output } as unknown as ToolSet[string] });
  return tools.search_code.toModelOutput!({ toolCallId: "c1", input: {}, output: undefined });
}

const hitLines = (count: number) =>
  Array.from({ length: count }, (_, i) => `repo/src/file${i}.ts:${i + 1}: const hit${i} = true`).join("\n");

describe("capToolResults", () => {
  it("leaves a result at or under the cap unchanged", async () => {
    const text = "x".repeat(MAX_TOOL_RESULT_CHARS);
    expect(await modelOutputOf({ type: "text", value: text })).toEqual({ type: "text", value: text });
  });

  it("cuts a longer result at a line boundary and ends with a marker holding the real counts", async () => {
    const text = hitLines(400);
    const output = await modelOutputOf({ type: "text", value: text });
    if (output.type !== "text") throw new Error("expected text");
    const [shown, marker] = [output.value.slice(0, output.value.lastIndexOf("\n")), output.value.slice(output.value.lastIndexOf("\n") + 1)];
    expect(shown.length).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
    expect(text.startsWith(shown + "\n")).toBe(true); // whole lines only
    expect(marker).toBe(
      `[truncated: ${shown.length.toLocaleString("en-US")} of ${text.length.toLocaleString("en-US")} characters shown; ask for a narrower query]`
    );
  });

  it("caps an error text the same way", async () => {
    const output = await modelOutputOf({ type: "error-text", value: hitLines(400) });
    expect(output.type).toBe("error-text");
    expect(JSON.stringify(output)).toContain("[truncated:");
  });

  it("caps text parts of a content result as one budget, keeps images, and appends one marker", async () => {
    const image = { type: "file", mediaType: "image/png", data: { type: "data", data: "AAAA" } } as const;
    const output = await modelOutputOf({
      type: "content",
      value: [{ type: "text", text: hitLines(150) }, image, { type: "text", text: hitLines(150) }],
    });
    if (output.type !== "content") throw new Error("expected content");
    const texts = output.value.flatMap((part) => (part.type === "text" ? [part.text] : []));
    expect(output.value).toContainEqual(image);
    expect(texts.filter((text) => text.startsWith("[truncated:"))).toHaveLength(1);
    const shownChars = texts.filter((text) => !text.startsWith("[truncated:")).reduce((sum, text) => sum + text.length, 0);
    expect(shownChars).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
  });

  it("cuts a result with no line breaks at the cap, without splitting a multi-byte character", async () => {
    const emoji = "😀".repeat(MAX_TOOL_RESULT_CHARS); // two UTF-16 units each
    const output = await modelOutputOf({ type: "text", value: emoji });
    if (output.type !== "text") throw new Error("expected text");
    const shown = output.value.slice(0, output.value.indexOf("\n"));
    expect(shown.length).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
    expect(shown).toBe("😀".repeat(shown.length / 2)); // no lone surrogate
    expect(output.value).toContain(`of ${emoji.length.toLocaleString("en-US")} characters shown`);
  });

  it("turns a long JSON result into capped text", async () => {
    const output = await modelOutputOf({ type: "json", value: { hits: hitLines(400).split("\n") } });
    expect(output.type).toBe("text");
    expect(JSON.stringify(output)).toContain("[truncated:");
  });

  it("leaves a tool without toModelOutput as it is", () => {
    const plain = { inputSchema: {} } as unknown as ToolSet[string];
    expect(capToolResults({ plain }).plain).toBe(plain);
  });
});

const toolResult = (toolCallId: string, value: string): ModelMessage => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId, toolName: "search_code", output: { type: "text", value } }],
});

describe("stubOldToolResults", () => {
  const big = "y".repeat(14230);

  it("stubs tool results older than the previous step and keeps the latest, and the earlier turns", () => {
    const messages: ModelMessage[] = [
      toolResult("old-turn", big), // arrived with the request
      { role: "user", content: "question" },
      toolResult("step-0", big),
      toolResult("step-1", big),
      toolResult("step-2", big),
    ];
    const stubbed = stubOldToolResults(messages, 2);
    const valueOf = (message: ModelMessage) => JSON.stringify(message);
    expect(valueOf(stubbed[0])).toContain(big);
    expect(valueOf(stubbed[2])).toContain("[earlier tool result omitted: 14,230 characters]");
    expect(valueOf(stubbed[3])).toContain("[earlier tool result omitted: 14,230 characters]");
    expect(valueOf(stubbed[4])).toContain(big);
    expect(messages[2]).toEqual(toolResult("step-0", big)); // input not mutated
  });

  it("does not stub a stub again or a result shorter than its stub", () => {
    const messages: ModelMessage[] = [
      toolResult("a", "[earlier tool result omitted: 14,230 characters]"),
      toolResult("b", "3 matches"),
      toolResult("c", big),
    ];
    expect(stubOldToolResults(messages, 0).slice(0, 2)).toEqual(messages.slice(0, 2));
  });
});
