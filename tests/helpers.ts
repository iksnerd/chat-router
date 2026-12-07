import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";

export async function collect<T>(stream: ReadableStream<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of stream as unknown as AsyncIterable<T>) items.push(item);
  return items;
}

type ModelStreamChunk = { type: string } & Record<string, unknown>;

const MOCK_USAGE = {
  inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 10, text: 10, reasoning: 4 },
};

/** A language model that streams the given provider chunks, then finishes with `finishReason`. */
export function streamingModel(chunks: ModelStreamChunk[], finishReason = "stop") {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start", warnings: [] },
          ...chunks,
          { type: "finish", finishReason: { unified: finishReason, raw: undefined }, usage: MOCK_USAGE },
        ],
      }),
    }),
  } as ConstructorParameters<typeof MockLanguageModelV4>[0]);
}
