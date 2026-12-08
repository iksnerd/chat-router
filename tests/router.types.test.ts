import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { describe, expect, expectTypeOf, it } from "vitest";
import { RouterConfigError, createRouter } from "../src/router";

const providers = {
  google: { isConfigured: () => true, create: () => createGoogleGenerativeAI({ apiKey: "fake" }) },
  groq: { isConfigured: () => true, create: () => createGroq({ apiKey: "fake" }) },
};

describe("createRouter types", () => {
  it("accepts a real Gemini id and types the resolved id as the union of the catalog's ids", () => {
    const router = createRouter({
      providers,
      models: [
        { id: "gemini-3.8-flash", provider: "google", size: "medium" },
        { id: "openai/gpt-oss-120b", provider: "groq", size: "large" },
      ],
    });
    expectTypeOf(router.resolveModel("gemini-3.8-flash").id).toEqualTypeOf<"gemini-3.8-flash" | "openai/gpt-oss-120b">();
    expectTypeOf(router.defaultModelId()).toEqualTypeOf<"gemini-3.8-flash" | "openai/gpt-oss-120b">();
  });

  it("rejects a row whose provider is not a key of providers", () => {
    expect(() =>
      createRouter({
        providers,
        models: [
          // @ts-expect-error "mistral" is not one of the providers
          { id: "gemini-3.8-flash", provider: "mistral", size: "medium" },
        ],
      }),
    ).toThrow(RouterConfigError);
  });

  it("types the default model as one of the catalog's ids", () => {
    expect(() =>
      createRouter({
        providers,
        models: [{ id: "gemini-3.8-flash", provider: "google", size: "medium" }],
        // @ts-expect-error not a row of the catalog
        defaultModel: "gemini-3.5-flash",
      }),
    ).toThrow(RouterConfigError);
  });

  it("accepts only all or none for whenNoneConfigured", () => {
    const models = [{ id: "gemini-3.8-flash", provider: "google", size: "medium" }] as const;
    createRouter({ providers, models, whenNoneConfigured: "all" });
    createRouter({ providers, models, whenNoneConfigured: "none" });
    // @ts-expect-error not "all" or "none"
    createRouter({ providers, models, whenNoneConfigured: "some" });
  });
});
