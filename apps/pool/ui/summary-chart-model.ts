import type { PoolUsageSummaryResult } from "../usage-overview-contract.ts";
import { calendarDay, formatCount, plural } from "./summary-format.ts";
import { forecastFor, zurichDay, type Day, type Metric } from "./summary-model.ts";

// What the main chart draws beyond the bars: its axis, the producer's forecast and the days the
// pool ran dry. Every mark comes from the summary; nothing here estimates.

/** Five evenly spaced axis values from 0 to a round top just above the tallest mark. */
export function axisTicks(top: number): number[] {
  const quarter = (Math.max(top, 0) * 1.02) / 4;
  if (!(quarter > 0)) return [0, 0.25, 0.5, 0.75, 1];
  const power = 10 ** Math.floor(Math.log10(quarter));
  const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((k) => quarter / power <= k)! * power;
  return [0, 1, 2, 3, 4].map((index) => index * step);
}

/** Date labels every few columns, so they never crowd at any range. */
export const tickEvery = (columns: number) =>
  columns > 120 ? 30 : columns > 60 ? 14 : columns > 25 ? 7 : 2;

/**
 * The producer's all-labs forecast for the days after the last drawn one: a week past a 7-day
 * range, two weeks past longer ones. Today's actual stays a bar and is never replaced.
 */
export function chartForecast(
  summary: PoolUsageSummaryResult,
  metric: Metric,
  days: readonly Day[],
) {
  const forecast = forecastFor(summary.forecasts, null, metric);
  if (forecast?.status !== "available") return [];
  const last = days.at(-1)?.day;
  return forecast.daily
    .filter((day) => last === undefined || calendarDay(day.day) > last)
    .slice(0, days.length <= 7 ? 7 : 14);
}

/** The forecast's legend entry, in the approved mock's words when there is none to draw. */
export function forecastNote(summary: PoolUsageSummaryResult, metric: Metric, band: boolean) {
  const forecast = forecastFor(summary.forecasts, null, metric);
  // The 80% claim is the producer's interval, so it is made only where a band is drawn.
  if (forecast?.status === "available") return band ? "Forecast, 80% range" : "Forecast";
  return forecast?.reason === "insufficient-use"
    ? "Forecast: Not enough use"
    : "Forecast: Learning";
}

/**
 * The days the pool refused requests for limits, from the summary's own count. The two heaviest
 * drawn days are marked, oldest first, as the approved mock marks them.
 */
export function chartAnnotations(summary: PoolUsageSummaryResult, days: readonly Day[]) {
  const shown = new Set(days.map((day) => day.day));
  const refused = new Map<string, number>();
  for (const group of summary.daily)
    for (const bucket of group.buckets) {
      if (bucket.limited <= 0) continue;
      const day = zurichDay(bucket.at);
      if (shown.has(day)) refused.set(day, (refused.get(day) ?? 0) + bucket.limited);
    }
  return [...refused]
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .slice(0, 2)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, count], index) => ({
      day,
      count,
      text:
        index === 0
          ? `Pool ran dry · ${plural(count, "refusal", "refusals")}`
          : `Ran dry · ${formatCount(count)}`,
    }));
}
