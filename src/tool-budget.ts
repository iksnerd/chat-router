import type { ToolSet } from "ai";

/**
 * The tools a model is offered. Every tool's schema is re-sent on each step of a tool loop, so a model that
 * cannot carry the full set (`limited`, usually `router.isLowTpm(id)`) gets only the `leanTools` that exist in
 * `tools`. Any other model, an empty `leanTools` and a lean list that matches no tool all return `tools` itself,
 * so the chat never ends up with none. The tools passed in are not changed.
 */
export function toolsForModel(tools: ToolSet, leanTools: readonly string[], limited: boolean): ToolSet {
  if (leanTools.length === 0 || !limited) return tools;
  const lean = Object.fromEntries(Object.entries(tools).filter(([name]) => leanTools.includes(name)));
  return Object.keys(lean).length > 0 ? lean : tools;
}
