import { planAllowanceWindows, type PlanAllowanceCatalog } from "apps";
import type { Account, UsageWindow } from "../contract.ts";
import { quotaCollectInterval } from "../reading-cadence.ts";

export type LimitAccount = Pick<Account, "provider" | "plan" | "windows"> &
  Partial<Pick<Account, "freshness">>;

/** Current means younger than the collector's re-read age; a quota reset does not renew it. */
export function hasCurrentLimitReading(
  account: LimitAccount,
  seconds: number,
  at: number,
): boolean {
  return (
    account.freshness === "fresh" &&
    account.windows.some((window) => {
      const observed = Date.parse(window.observedAt ?? "");
      return (
        window.windowSeconds === seconds &&
        window.remainingRatio !== null &&
        Number.isFinite(window.remainingRatio) &&
        Number.isFinite(observed) &&
        observed <= at &&
        at - observed < quotaCollectInterval
      );
    })
  );
}

/**
 * A window's last reading counts at its value until the window's own reset passes; after that it
 * is unread until read again. Its age never drops or changes it. Without a reset time it is held
 * at most the window's own length from when it was read.
 */
export function heldReading(window: UsageWindow, at: number): boolean {
  if (window.remainingRatio === null || !Number.isFinite(window.remainingRatio)) return false;
  const reset = Date.parse(window.resetAt ?? "");
  if (Number.isFinite(reset)) return at < reset;
  const observed = Date.parse(window.observedAt ?? "");
  return (
    window.windowSeconds !== null &&
    Number.isFinite(observed) &&
    at < observed + window.windowSeconds * 1000
  );
}

const chartWindows = new Set([18_000, 604_800]);
const noCatalog: PlanAllowanceCatalog = { entries: [] };

/**
 * Plan support is separate from a current allowance measurement. Windows the account actually
 * reports always count, even where the catalog calls the plan unlimited; the catalog only adds
 * windows it currently knows. Without a catalog only reported windows count.
 */
export function supportedLimitWindows(
  account: LimitAccount,
  catalog: PlanAllowanceCatalog = noCatalog,
  now: number = Date.now(),
): readonly number[] {
  const reported = account.windows
    .map((window) => window.windowSeconds)
    .filter((seconds): seconds is number => seconds !== null && chartWindows.has(seconds));
  return planAllowanceWindows(
    catalog,
    account.provider,
    account.plan ?? null,
    reported,
    now,
  ).filter((seconds) => chartWindows.has(seconds));
}
