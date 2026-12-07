import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrokenCircuitError } from "cockatiel";
import { PROVIDER_COOLDOWN_MS, providerBreaker, resetProviderHealth } from "../src/provider-health";

const failover = () => Promise.reject({ statusCode: 429 });
const badRequest = () => Promise.reject({ statusCode: 400 });
const ok = () => Promise.resolve("ok");

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  resetProviderHealth();
});

async function trip(provider: "groq" | "nvidia" | "google", times: number, call = failover) {
  for (let i = 0; i < times; i++) await providerBreaker(provider).execute(call).catch(() => undefined);
}

describe("providerBreaker", () => {
  it("lets calls through until two failover errors in a row", async () => {
    await trip("groq", 1);
    await expect(providerBreaker("groq").execute(ok)).resolves.toBe("ok");
  });

  it("opens after two failover errors in a row, for that provider only", async () => {
    await trip("groq", 2);
    await expect(providerBreaker("groq").execute(ok)).rejects.toBeInstanceOf(BrokenCircuitError);
    await expect(providerBreaker("nvidia").execute(ok)).resolves.toBe("ok");
  });

  it("does not count an error another provider would also give, like a bad request", async () => {
    await trip("groq", 5, badRequest);
    await expect(providerBreaker("groq").execute(ok)).resolves.toBe("ok");
  });

  it("lets one call through after the cooldown, and closes again when it succeeds", async () => {
    await trip("groq", 2);
    await vi.advanceTimersByTimeAsync(PROVIDER_COOLDOWN_MS + 1);
    await expect(providerBreaker("groq").execute(ok)).resolves.toBe("ok");
    await expect(providerBreaker("groq").execute(ok)).resolves.toBe("ok");
  });

  it("opens again at once when the single call after the cooldown fails", async () => {
    await trip("groq", 2);
    await vi.advanceTimersByTimeAsync(PROVIDER_COOLDOWN_MS + 1);
    await trip("groq", 1);
    await expect(providerBreaker("groq").execute(ok)).rejects.toBeInstanceOf(BrokenCircuitError);
  });
});
