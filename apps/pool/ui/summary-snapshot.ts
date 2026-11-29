import type { ChangeReceipt } from "apps/client";
import type { PoolCapacityHistory } from "../capacity-contract.ts";
import type { PoolUsageSummaryResult } from "../usage-overview-contract.ts";

export const topics = ["accounts", "apps", "membership", "session", "pool-usage", "pool-prices"];
export const capacityTopics = [...topics, "pool-readings", "pool-samples"];
/**
 * Usage and capacity move with every request the pool serves and every reading it collects, so
 * both accept a read whose heads moved and catch up once they settle (see `viewReads`).
 */
export const summaryReads = { topics, settle: ["pool-usage"] } as const;
export const capacityReads = {
  topics: capacityTopics,
  settle: ["pool-usage", "pool-readings", "pool-samples"],
} as const;
/** A part's version without the heads that move on their own: what it saw of members and accounts. */
export const authorityOf = (version: string) =>
  version
    .split("\n")
    .filter((line) => !summaryReads.settle.some((topic) => line.startsWith(`${topic}:`)))
    .join("\n");
/**
 * Capacity may be read again on its own, beside the summary on screen, only while no load runs and
 * the heads it would be read at are the ones that summary was read at.
 */
export const capacityOnly = (shown: string | undefined, version: string, busy: boolean) =>
  !busy && shown !== undefined && shown === version;
/** Two parts may be shown together only when they saw the same members and accounts. */
export const combinable = (a: string | undefined, b: string | undefined) =>
  a === undefined || b === undefined || authorityOf(a) === authorityOf(b);
/**
 * How parts read at different versions catch up: at once when they saw different members or
 * accounts, once usage settles when only usage moved between them, not at all when they agree.
 */
export const catchUp = (versions: Iterable<string>): "now" | "settle" | undefined => {
  const distinct = [...new Set(versions)];
  if (distinct.length < 2) return undefined;
  return new Set(distinct.map(authorityOf)).size > 1 ? "now" : "settle";
};
/** The readings and samples a receipt was read at, which `versionOf` leaves out. */
export const readingsOf = (receipt: ChangeReceipt) =>
  receipt.revisions
    .filter((hint) => hint.topic === "pool-readings" || hint.topic === "pool-samples")
    .map((hint) => `${hint.topic}:${hint.resource}=${hint.revision}`)
    .sort()
    .join("\n");
export const versionOf = (receipt: ChangeReceipt) =>
  receipt.revisions
    .filter((hint) => topics.includes(hint.topic))
    .map((hint) => `${hint.topic}:${hint.resource}=${hint.revision}`)
    .sort()
    .join("\n");
/** Hourly requests ride along with the summary; an hour Home fully captured but empty is a zero. */
export function withRequests(capacity: PoolCapacityHistory, summary: PoolUsageSummaryResult) {
  const complete = new Set(summary.homeCapture.completeHours.map((at) => Date.parse(at)));
  const captured = summary.homeCapture.capturedAt
    ? Date.parse(summary.homeCapture.capturedAt)
    : null;
  const hourly = new Map(
    summary.requestsByHour.map((point) => [`${point.provider} ${Date.parse(point.at)}`, point]),
  );
  return {
    ...capacity,
    points: capacity.points.map((point) => {
      const read = hourly.get(`${point.provider} ${point.hour}`);
      const whole = complete.has(point.hour);
      return {
        ...point,
        requests: read?.requests ?? (whole ? 0 : null),
        coverage: read?.coverage ?? (whole ? 1 : null),
        sourceAt: read !== undefined || whole ? captured : null,
      };
    }),
  };
}
