import { APICallError } from "ai";
import { describe, expect, it } from "vitest";
import { GENERIC_MODEL_ERROR, userFacingModelError } from "../src/error-message";

const apiError = (statusCode: number, responseHeaders: Record<string, string> = {}, message = "failed") =>
  new APICallError({ message, url: "https://x.test", requestBodyValues: {}, statusCode, responseHeaders });

describe("userFacingModelError", () => {
  it("says how long to wait when a provider rate limited the request", () => {
    const text = userFacingModelError(
      apiError(429, { "retry-after": "30", "x-ratelimit-reset-tokens": "55.8s" }, "Rate limit reached on tokens per minute (TPM)")
    );
    expect(text).toContain("rate limit");
    expect(text).toContain("56 seconds");
    expect(text).toContain("another model");
  });
  it("says to wait a moment when the provider gave no time", () => {
    expect(userFacingModelError(apiError(429))).toContain("a moment");
  });
  it("rounds a short wait up to a whole second", () => {
    expect(userFacingModelError(apiError(429, { "retry-after-ms": "350" }))).toContain("1 second");
  });
  it("keeps the generic text for every other error", () => {
    expect(userFacingModelError(apiError(503))).toBe(GENERIC_MODEL_ERROR);
    expect(userFacingModelError(new Error("boom"))).toBe(GENERIC_MODEL_ERROR);
    expect(userFacingModelError(undefined)).toBe(GENERIC_MODEL_ERROR);
  });
});
