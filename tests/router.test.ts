import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { wrapLanguageModel } from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTO_MODEL_ID, ModelNotAvailableError, RouterConfigError, createRouter, logUsage, type ModelRow, type RouterConfig, type Size } from "../src/router";

const isConfigured = { google: true, groq: true, nvidia: true };
const isConfiguredSpies = {
  google: vi.fn(() => isConfigured.google),
  groq: vi.fn(() => isConfigured.groq),
  nvidia: vi.fn(() => isConfigured.nvidia),
};

const providers = {
  google: { isConfigured: isConfiguredSpies.google, create: () => createGoogleGenerativeAI({ apiKey: "fake-google" }) },
  groq: { isConfigured: isConfiguredSpies.groq, create: () => createGroq({ apiKey: "fake-groq" }) },
  nvidia: {
    isConfigured: isConfiguredSpies.nvidia,
    create: () => createOpenAICompatible({ name: "nvidia", baseURL: "https://nvidia.test/v1", apiKey: "fake-nvidia" }),
  },
};

const models = [
  { id: "gemini-3.5-flash-lite", provider: "google", size: "small" },
  { id: "gemini-3.8-flash", provider: "google", size: "medium" },
  { id: "gemini-3.1-pro-preview", provider: "google", size: "large" },
  { id: "openai/gpt-oss-120b", provider: "groq", size: "large", tpm: 8_000 },
  { id: "poolside/laguna-xs-2.1", provider: "nvidia", size: "small", tpm: 40_000 },
  { id: "z-ai/glm-5.3-flash", provider: "nvidia", size: "medium", tpm: 40_000 },
] as const satisfies readonly ModelRow<typeof providers>[];

type Extras = Pick<
  RouterConfig<typeof providers, typeof models>,
  "defaultModel" | "hostDefault" | "hostEnabled" | "toolTurnMinTpm" | "onLowTpm" | "whenNoneConfigured" | "order"
>;
const makeRouter = (extras: Extras = {}) => createRouter({ providers, models, ...extras });

const configureOnly = (...names: (keyof typeof isConfigured)[]) => {
  for (const name of Object.keys(isConfigured) as (keyof typeof isConfigured)[]) isConfigured[name] = names.includes(name);
};
const idsOf = (chain: { id: string }[]) => chain.map(({ id }) => id);

beforeEach(() => {
  configureOnly("google", "groq", "nvidia");
  for (const spy of Object.values(isConfiguredSpies)) spy.mockClear();
});
afterEach(() => vi.restoreAllMocks());

describe("resolveModel", () => {
  it("falls back to the first available model when none is requested", () => {
    const { id, model } = makeRouter().resolveModel();
    expect(id).toBe("gemini-3.5-flash-lite");
    expect(model).toMatchObject({ modelId: "gemini-3.5-flash-lite" });
  });

  it.each(models.map((row) => [row.id, row.provider] as const))("resolves %s through its own provider", (requested, provider) => {
    const { id, model } = makeRouter().resolveModel(requested);
    expect(id).toBe(requested);
    expect(model).toMatchObject({ modelId: requested, provider: expect.stringContaining(provider) });
  });

  it("refuses an id that is not listed, naming it truncated to 64 characters", () => {
    const requested = `gpt-${"x".repeat(200)}`;
    const error = (() => {
      try {
        makeRouter().resolveModel(requested);
      } catch (caught) {
        return caught;
      }
    })();
    expect(error).toBeInstanceOf(ModelNotAvailableError);
    expect((error as Error).message).toBe(`Model "${requested.slice(0, 64)}" is not available.`);
  });

  it("rejects a provider-prefixed id", () => {
    expect(() => makeRouter().resolveModel("google:gemini-3.8-flash")).toThrow(ModelNotAvailableError);
  });

  it("answers auto with the default model", () => {
    expect(makeRouter({ defaultModel: "gemini-3.8-flash" }).resolveModel("auto").id).toBe("gemini-3.8-flash");
  });

  it("answers an id the host disabled with the default model", () => {
    const router = makeRouter({ defaultModel: "gemini-3.8-flash", hostEnabled: () => new Set(["gemini-3.8-flash"]) });
    expect(router.resolveModel("z-ai/glm-5.3-flash").id).toBe("gemini-3.8-flash");
  });

  it("still refuses an id that is not in the catalog when the host restricts ids", () => {
    const router = makeRouter({ hostEnabled: () => new Set(["gemini-3.8-flash"]) });
    expect(() => router.resolveModel("gpt-5")).toThrow(ModelNotAvailableError);
  });

  it("ignores a hostEnabled set that names no known id", () => {
    const router = makeRouter({ hostEnabled: () => new Set(["no-such-model"]) });
    expect(router.resolveModel("z-ai/glm-5.3-flash").id).toBe("z-ai/glm-5.3-flash");
  });
});

describe("resolveChain", () => {
  it("returns the requested model first, then one row per other provider nearest in size", () => {
    expect(idsOf(makeRouter().resolveChain("openai/gpt-oss-120b"))).toEqual([
      "openai/gpt-oss-120b",
      "gemini-3.1-pro-preview",
      "z-ai/glm-5.3-flash",
    ]);
  });

  it("prefers the smaller row over the larger one on a tie", () => {
    const tieModels = [
      { id: "gemini-3.8-flash", provider: "google", size: "medium" },
      { id: "nv-small", provider: "nvidia", size: "small" },
      { id: "nv-large", provider: "nvidia", size: "large" },
    ] as const satisfies readonly ModelRow<typeof providers>[];
    const router = createRouter({ providers, models: tieModels });
    expect(idsOf(router.resolveChain("gemini-3.8-flash"))).toEqual(["gemini-3.8-flash", "nv-small"]);
  });

  it("skips providers that are not configured", () => {
    configureOnly("google");
    expect(idsOf(makeRouter().resolveChain("gemini-3.8-flash"))).toEqual(["gemini-3.8-flash"]);
  });

  it("keeps the requested model first even when its own provider is not configured", () => {
    configureOnly("groq", "nvidia");
    expect(idsOf(makeRouter().resolveChain("gemini-3.8-flash"))).toEqual(["gemini-3.8-flash", "openai/gpt-oss-120b", "z-ai/glm-5.3-flash"]);
  });

  it("refuses an id that is not listed", () => {
    expect(() => makeRouter().resolveChain("gpt-5")).toThrow(ModelNotAvailableError);
  });

  it.each([["an explicit id", "gemini-3.8-flash"], ["no id", undefined], ["auto", "auto"]])(
    "calls isConfigured exactly once per provider with %s",
    (_label, requested) => {
      makeRouter().resolveChain(requested);
      for (const spy of Object.values(isConfiguredSpies)) expect(spy).toHaveBeenCalledTimes(1);
    },
  );

  describe("with hostEnabled", () => {
    const enabled = (...ids: string[]) => ({ hostEnabled: () => new Set(ids) });

    it("removes the rows the host left out of the chain, but keeps the requested one when it is enabled", () => {
      const router = makeRouter(enabled("openai/gpt-oss-120b", "gemini-3.8-flash"));
      expect(idsOf(router.resolveChain("openai/gpt-oss-120b"))).toEqual(["openai/gpt-oss-120b", "gemini-3.8-flash"]);
    });

    it("answers a request for a restricted row with the default model, not an error", () => {
      const router = makeRouter(enabled("openai/gpt-oss-120b", "gemini-3.8-flash"));
      expect(idsOf(router.resolveChain("z-ai/glm-5.3-flash"))[0]).toBe("gemini-3.8-flash");
    });

    it("is ignored when it names only unknown ids", () => {
      const router = makeRouter(enabled("no-such-model"));
      expect(idsOf(router.resolveChain("z-ai/glm-5.3-flash"))[0]).toBe("z-ai/glm-5.3-flash");
    });

    it("keeps Auto inside the enabled rows", () => {
      const router = makeRouter(enabled("openai/gpt-oss-120b", "z-ai/glm-5.3-flash"));
      expect(idsOf(router.resolveChain("auto", "small"))).toEqual(["z-ai/glm-5.3-flash", "openai/gpt-oss-120b"]);
    });
  });

  describe("with Auto", () => {
    const auto = (size: Size) => idsOf(makeRouter().resolveChain("auto", size));

    it("picks the row nearest the size in each provider, closest first, ties in provider order", () => {
      expect(auto("small")).toEqual(["gemini-3.5-flash-lite", "poolside/laguna-xs-2.1", "openai/gpt-oss-120b"]);
      expect(auto("medium")).toEqual(["gemini-3.8-flash", "z-ai/glm-5.3-flash", "openai/gpt-oss-120b"]);
      expect(auto("large")).toEqual(["gemini-3.1-pro-preview", "openai/gpt-oss-120b", "z-ai/glm-5.3-flash"]);
    });

    it("uses only configured providers", () => {
      configureOnly("groq");
      expect(auto("small")).toEqual(["openai/gpt-oss-120b"]);
    });

    it("falls back to the default model when no provider is configured", () => {
      configureOnly();
      expect(auto("large")).toEqual(["gemini-3.5-flash-lite"]);
    });
  });

  describe("on a tool turn", () => {
    const toolTurn = (requested: string, size?: Size, options: { hasLeanTools?: boolean } = {}) =>
      idsOf(makeRouter().resolveChain(requested, size, { toolTurn: true, ...options }));

    it("moves rows below the tpm floor last", () => {
      expect(toolTurn("auto", "large")).toEqual(["gemini-3.1-pro-preview", "z-ai/glm-5.3-flash", "openai/gpt-oss-120b"]);
      expect(toolTurn("gemini-3.8-flash")).toEqual(["gemini-3.8-flash", "z-ai/glm-5.3-flash", "openai/gpt-oss-120b"]);
    });

    it("keeps a requested low-tpm model first", () => {
      expect(toolTurn("openai/gpt-oss-120b")).toEqual(["openai/gpt-oss-120b", "gemini-3.1-pro-preview", "z-ai/glm-5.3-flash"]);
    });

    it("keeps a low-tpm row as the last resort when it is the only other provider", () => {
      configureOnly("google", "groq");
      expect(toolTurn("gemini-3.8-flash")).toEqual(["gemini-3.8-flash", "openai/gpt-oss-120b"]);
    });

    it("leaves the order alone when it is not a tool turn", () => {
      expect(idsOf(makeRouter().resolveChain("auto", "large"))).toEqual(["gemini-3.1-pro-preview", "openai/gpt-oss-120b", "z-ai/glm-5.3-flash"]);
    });

    it("honours toolTurnMinTpm", () => {
      const router = makeRouter({ toolTurnMinTpm: 5_000 });
      expect(idsOf(router.resolveChain("gemini-3.8-flash", undefined, { toolTurn: true }))).toEqual([
        "gemini-3.8-flash",
        "openai/gpt-oss-120b",
        "z-ai/glm-5.3-flash",
      ]);
    });

    describe("the low-tpm callback", () => {
      it("is called once with the id and tpm when the first row is low-tpm and there is no lean tool set", () => {
        const onLowTpm = vi.fn();
        makeRouter({ onLowTpm }).resolveChain("openai/gpt-oss-120b", undefined, { toolTurn: true });
        expect(onLowTpm).toHaveBeenCalledTimes(1);
        expect(onLowTpm).toHaveBeenCalledWith("openai/gpt-oss-120b", 8_000);
      });

      it.each([
        ["the low-tpm row is only a later candidate", "gemini-3.8-flash", { toolTurn: true }],
        ["a lean tool set exists", "openai/gpt-oss-120b", { toolTurn: true, hasLeanTools: true }],
        ["it is not a tool turn", "openai/gpt-oss-120b", { toolTurn: false }],
      ])("is not called when %s", (_name, requested, options) => {
        const onLowTpm = vi.fn();
        makeRouter({ onLowTpm }).resolveChain(requested, undefined, options);
        expect(onLowTpm).not.toHaveBeenCalled();
      });

      it("defaults to console.warn", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        makeRouter().resolveChain("openai/gpt-oss-120b", undefined, { toolTurn: true });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain("openai/gpt-oss-120b");
      });
    });
  });
});

describe("availableIds", () => {
  it("lists the models of configured providers, in catalog order", () => {
    configureOnly("groq", "nvidia");
    expect(makeRouter().availableIds()).toEqual(["openai/gpt-oss-120b", "poolside/laguna-xs-2.1", "z-ai/glm-5.3-flash"]);
  });

  it("lists nothing when no provider is configured", () => {
    configureOnly();
    expect(makeRouter().availableIds()).toEqual([]);
  });

  it("lists every model when no provider is configured and whenNoneConfigured is all", () => {
    configureOnly();
    expect(makeRouter({ whenNoneConfigured: "all" }).availableIds()).toEqual(models.map((row) => row.id));
  });

  it("lists only the models of configured providers when whenNoneConfigured is all and one is configured", () => {
    configureOnly("groq");
    expect(makeRouter({ whenNoneConfigured: "all" }).availableIds()).toEqual(["openai/gpt-oss-120b"]);
  });

  it("lists nothing for a configured provider that has no rows", () => {
    const router = createRouter({ providers, models: [{ id: "gemini-3.8-flash", provider: "google", size: "medium" }] });
    configureOnly("groq");
    expect(router.availableIds()).toEqual([]);
  });

  it("limits the list to the models the host enables", () => {
    const router = makeRouter({ hostEnabled: () => new Set(["poolside/laguna-xs-2.1", "gemini-3.8-flash"]) });
    expect(router.availableIds()).toEqual(["gemini-3.8-flash", "poolside/laguna-xs-2.1"]);
  });

  it("ignores a host restriction that leaves nothing", () => {
    configureOnly("groq");
    const router = makeRouter({ hostEnabled: () => new Set(["gemini-3.8-flash"]) });
    expect(router.availableIds()).toEqual(["openai/gpt-oss-120b"]);
  });
});

describe("defaultModelId", () => {
  it("prefers hostDefault when it is available", () => {
    const router = makeRouter({ hostDefault: () => "poolside/laguna-xs-2.1", defaultModel: "gemini-3.8-flash" });
    expect(router.defaultModelId()).toBe("poolside/laguna-xs-2.1");
  });

  it("falls to config.defaultModel when hostDefault is unavailable or unknown", () => {
    configureOnly("google");
    expect(makeRouter({ hostDefault: () => "poolside/laguna-xs-2.1", defaultModel: "gemini-3.8-flash" }).defaultModelId()).toBe("gemini-3.8-flash");
    expect(makeRouter({ hostDefault: () => "no-such-model", defaultModel: "gemini-3.8-flash" }).defaultModelId()).toBe("gemini-3.8-flash");
  });

  it("falls to the first available model when neither is available", () => {
    configureOnly("groq", "nvidia");
    expect(makeRouter({ defaultModel: "gemini-3.8-flash" }).defaultModelId()).toBe("openai/gpt-oss-120b");
  });

  it("falls to the first catalog id when nothing is available and no default is set", () => {
    configureOnly();
    expect(makeRouter().defaultModelId()).toBe("gemini-3.5-flash-lite");
  });

  it("falls to config.defaultModel when nothing is available", () => {
    configureOnly();
    expect(makeRouter({ defaultModel: "z-ai/glm-5.3-flash" }).defaultModelId()).toBe("z-ai/glm-5.3-flash");
  });
});

describe("isAllowedModel and isRequestableModel", () => {
  it("accepts auto as a request but not as a model id", () => {
    const router = makeRouter();
    expect(router.isRequestableModel("auto")).toBe(true);
    expect(router.isAllowedModel("auto")).toBe(false);
    expect(router.isRequestableModel("gemini-3.8-flash")).toBe(true);
    expect(router.isRequestableModel("gpt-5")).toBe(false);
  });
});

describe("createRouter validation", () => {
  const row = (id: string, provider = "google", size = "medium") => ({ id, provider, size });
  const build = (config: object) => () => createRouter({ providers, models, ...config } as never);
  const invalid = (config: object, message: string | RegExp) => {
    expect(build(config)).toThrow(RouterConfigError);
    expect(build(config)).toThrow(message);
  };

  it("is a named Error subclass", () => {
    const error = new RouterConfigError("x");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("RouterConfigError");
  });

  it("accepts the fixture config", () => {
    expect(build({})).not.toThrow();
  });

  it("rejects an empty catalog", () => invalid({ models: [] }, /no models/i));

  it("rejects two rows with the same id, naming both providers", () => {
    invalid({ models: [row("same-id", "google"), row("same-id", "groq", "large")] }, /"same-id".*google.*groq/);
  });

  it("rejects a row whose id is the reserved auto id", () => {
    invalid({ models: [row(AUTO_MODEL_ID)] }, /"auto"/);
  });

  it("rejects a row whose provider is not in providers", () => {
    invalid({ models: [row("m", "mistral")] }, /"mistral"/);
  });

  it("rejects a provider name containing a colon", () => {
    const colonProviders = { "a:b": providers.google };
    expect(() => createRouter({ providers: colonProviders, models: [row("m", "a:b")] } as never)).toThrow(RouterConfigError);
    expect(() => createRouter({ providers: colonProviders, models: [row("m", "a:b")] } as never)).toThrow(/"a:b"/);
  });

  it("rejects a row size that is not in SIZES", () => {
    invalid({ models: [row("m", "google", "huge")] }, /"huge"/);
  });

  it.each([[0], [-5], [Number.NaN], [Infinity], ["8000"]])("rejects a tpm of %s", (tpm) => {
    invalid({ models: [{ ...row("m"), tpm }] }, /tpm/);
  });

  it("rejects an order entry that is not a provider", () => {
    invalid({ order: ["google", "mistral"] }, /"mistral"/);
  });

  it("rejects an order entry that appears twice", () => {
    invalid({ order: ["google", "groq", "google"] }, /"google"/);
  });

  it("rejects a defaultModel that is not in the catalog", () => {
    invalid({ defaultModel: "no-such-model" }, /"no-such-model"/);
  });

  it("appends providers missing from order, in providers key order", () => {
    const router = makeRouter({ order: ["nvidia"] });
    expect(idsOf(router.resolveChain("poolside/laguna-xs-2.1"))).toEqual(["poolside/laguna-xs-2.1", "gemini-3.5-flash-lite", "openai/gpt-oss-120b"]);
  });
});

describe("logUsage middleware", () => {
  const usage = {
    inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 10, text: 10, reasoning: 0 },
  };
  const finish = { type: "finish" as const, finishReason: { unified: "stop" as const, raw: "stop" }, usage };
  const streamOf = (chunks: object[]) =>
    wrapLanguageModel({
      model: new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({ chunks }) as never }) }),
      middleware: logUsage,
    });

  const readAll = async (stream: ReadableStream<unknown>) => {
    const parts: unknown[] = [];
    const reader = stream.getReader();
    for (let next = await reader.read(); !next.done; next = await reader.read()) parts.push(next.value);
    return parts;
  };

  it("passes every chunk through and logs usage once, on the finish chunk", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const chunks = [
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: "hi" },
      { type: "text-end", id: "t" },
      finish,
    ];
    const { stream } = await streamOf(chunks).doStream({ prompt: [] });
    expect(await readAll(stream)).toEqual(chunks);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith("[usage]", { inputTokens: 3, outputTokens: 10 });
  });

  it("logs nothing when the stream has no finish chunk", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { stream } = await streamOf([{ type: "text-start", id: "t" }]).doStream({ prompt: [] });
    await readAll(stream);
    expect(info).not.toHaveBeenCalled();
  });
});
