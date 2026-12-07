import { ConsecutiveBreaker, circuitBreaker, handleWhen, type CircuitBreakerPolicy } from "cockatiel";
import { isFailoverError } from "./failover";


/** How long a provider that keeps failing is left alone before one request is let through to test it. */
export const PROVIDER_COOLDOWN_MS = 60_000;

/** Failover errors in a row that open a provider's circuit. */
const FAILURES_TO_OPEN = 2;

/**
 * One circuit breaker per provider (cockatiel). It counts only errors that `isFailoverError` accepts, so a
 * bad request, which every provider would reject, never opens a circuit. While a circuit is open `execute`
 * throws `BrokenCircuitError` without calling the provider, so a down provider costs no wait; after
 * the cooldown one request tests it, and a success closes the circuit. In memory and per process: a
 * restart or a second instance starts clean, and nothing here is stored or shared.
 */
const breakers = new Map<string, CircuitBreakerPolicy>();

export function providerBreaker(id: string): CircuitBreakerPolicy {
  let breaker = breakers.get(id);
  if (!breaker) {
    breaker = circuitBreaker(handleWhen(isFailoverError), {
      halfOpenAfter: PROVIDER_COOLDOWN_MS,
      breaker: new ConsecutiveBreaker(FAILURES_TO_OPEN),
    });
    breakers.set(id, breaker);
  }
  return breaker;
}

/** Forgets every provider's state. For tests. */
export function resetProviderHealth(): void {
  breakers.clear();
}
