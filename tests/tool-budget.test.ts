import { tool, type ToolSet } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { toolsForModel } from "../src/tool-budget";

const makeTool = () => tool({ description: "a tool", inputSchema: z.object({}), execute: async () => "ok" });
const tools: ToolSet = { search_code: makeTool(), read_file: makeTool(), history: makeTool() };

describe("toolsForModel", () => {
  it("returns the same object when there is no lean list", () => {
    expect(toolsForModel(tools, [], true)).toBe(tools);
  });

  it("returns the same object when the model is not limited", () => {
    expect(toolsForModel(tools, ["search_code"], false)).toBe(tools);
  });

  it("returns only the named tools for a model that is limited", () => {
    const lean = toolsForModel(tools, ["search_code", "read_file"], true);
    expect(Object.keys(lean)).toEqual(["search_code", "read_file"]);
    expect(lean.search_code).toBe(tools.search_code);
  });

  it("ignores names the tool set does not have", () => {
    expect(Object.keys(toolsForModel(tools, ["search_code", "missing"], true))).toEqual(["search_code"]);
  });

  it("returns every tool when no lean name exists, so the chat is never left without tools", () => {
    expect(toolsForModel(tools, ["missing"], true)).toBe(tools);
  });

  it("does not change the tools passed in", () => {
    const before = { ...tools };
    const lean = toolsForModel(tools, ["history"], true);
    expect(lean).not.toBe(tools);
    expect(tools).toEqual(before);
    expect(Object.keys(tools)).toEqual(["search_code", "read_file", "history"]);
  });
});
