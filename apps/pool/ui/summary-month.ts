import type { PoolUsageSummaryResult } from "../usage-overview-contract.ts";
import { formatMonth } from "./summary-format.ts";
import { confidenceChip, forecastSentence, projectionLines } from "./summary-forecast-status.ts";
import {
  bucketValue,
  calendarDays,
  forecastFor,
  zurichDay,
  zurichMidnight,
} from "./summary-model.ts";

// The month card's numbers. It always reads est. cost, as the mock draws it, from the all-labs
// forecast's month projection; the month before is quoted only from records that cover all of it.

const firstOf = (day: string) => `${day.slice(0, 7)}-01`;
const monthBefore = (first: string) => {
  const at = new Date(`${first}T12:00:00Z`);
  at.setUTCMonth(at.getUTCMonth() - 1);
  return at.toISOString().slice(0, 10);
};

export interface PreviousMonth {
  readonly name: string;
  readonly value: number;
  /** Some of it is unpriced or on a day whose records aren't proven complete. */
  readonly atLeast: boolean;
}

/**
 * The previous month's est. cost, only when the answered range starts on or before its first day.
 * A month the range only partly covers is left out rather than quoted short.
 */
export function previousMonth(
  summary: PoolUsageSummaryResult,
  month: string,
): PreviousMonth | null {
  const first = monthBefore(month);
  if (Date.parse(summary.from) > zurichMidnight(first)) return null;
  if (Date.parse(summary.to) < zurichMidnight(month)) return null;
  const inMonth = (day: string) => day >= first && day < month;
  let value: number | null = null;
  let missing = 0;
  for (const group of summary.daily)
    for (const bucket of group.buckets) {
      if (!inMonth(zurichDay(bucket.at))) continue;
      const amount = bucketValue(bucket, "cost");
      if (amount !== null) value = (value ?? 0) + amount;
      missing +=
        bucket.details === null
          ? bucket.requests
          : bucket.requests - bucket.details.apiEstimate.pricedRequests;
    }
  if (value === null) return null;
  const known = new Set(summary.historyCoverage.knownDays);
  const unproven = calendarDays(summary.from, summary.to)
    .filter(inMonth)
    .some((day) => !known.has(day));
  return { name: formatMonth(first), value, atLeast: missing > 0 || unproven };
}

export type MonthCard =
  | {
      readonly kind: "forecast";
      readonly title: string;
      readonly value: string;
      readonly detail: string;
      /** Spent so far against the median; null when either is unknown. */
      readonly progress: number | null;
      readonly previous: PreviousMonth | null;
    }
  | {
      readonly kind: "none";
      readonly title: string;
      readonly chip: ReturnType<typeof confidenceChip>;
      readonly sentence: string;
      readonly previous: PreviousMonth | null;
    };

export function monthCard(summary: PoolUsageSummaryResult): MonthCard {
  const forecast = forecastFor(summary.forecasts, null, "cost");
  const month =
    forecast?.status === "available"
      ? forecast.month.from.slice(0, 10)
      : firstOf(zurichDay(summary.to));
  const title = `${formatMonth(month)}, est. cost`;
  const previous = previousMonth(summary, month);
  if (forecast?.status !== "available")
    return {
      kind: "none",
      title,
      chip: confidenceChip(forecast),
      sentence: forecastSentence(forecast, "cost", "all", summary.forecasts.warnings[0]),
      previous,
    };
  const projection = forecast.month;
  const lines = projectionLines(projection, "cost", {
    gapDays: summary.historyCoverage.gapDays,
    today: zurichDay(summary.to),
    asOf: forecast.calculatedAt,
    to: summary.to,
  });
  return {
    kind: "forecast",
    title,
    value: lines.value,
    detail: lines.detail,
    progress:
      projection.actual !== null && projection.median !== null && projection.median > 0
        ? Math.min(1, projection.actual / projection.median)
        : null,
    previous,
  };
}
