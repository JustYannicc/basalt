import type { ChangeReadRetry } from "apps/client";

type Reason = ChangeReadRetry["reason"];
const reasons: ReadonlySet<unknown> = new Set<Reason>(["moving", "unavailable", "hidden"]);
const isReason = (value: unknown): value is Reason => reasons.has(value);

/**
 * Why the change feed didn't accept a read, or undefined for any other failure. Checked by shape,
 * not `instanceof`: the class's module brings the whole UI client, which these controllers and
 * the tests that drive them must not load.
 */
export const retryReason = (error: unknown): Reason | undefined =>
  error instanceof Error &&
  "retryable" in error &&
  error.retryable === true &&
  "reason" in error &&
  isReason(error.reason)
    ? error.reason
    : undefined;
