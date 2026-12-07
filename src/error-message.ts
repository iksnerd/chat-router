import { APICallError } from "ai";
import { retryAfterMs } from "./step-retry";

export const GENERIC_MODEL_ERROR = "The model request failed. Please try again.";

/** What the user is told when a model stream fails: a rate limit says how long to wait, anything else stays generic. */
export function userFacingModelError(error: unknown): string {
  if (!APICallError.isInstance(error) || error.statusCode !== 429) return GENERIC_MODEL_ERROR;
  const waitMs = retryAfterMs(error);
  const wait =
    waitMs === undefined ? "a moment" : `${Math.max(1, Math.ceil(waitMs / 1000))} ${Math.ceil(waitMs / 1000) <= 1 ? "second" : "seconds"}`;
  return `The provider's rate limit was reached. Try again in ${wait}, or pick another model.`;
}
