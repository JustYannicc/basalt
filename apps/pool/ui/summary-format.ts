import { cost, tokens } from "./usage-format.ts";
import { formatMoment, utc } from "./moments.ts";
import { zurichDay, type Metric } from "./summary-model.ts";

const count = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat("en");
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 0 });

export const metricLabel: Record<Metric, string> = {
  cost: "Est. cost",
  tokens: "Tokens",
  requests: "Requests",
};

/** A known value in its metric's unit; unknown reads as a dash with a reason nearby. */
export function formatMetric(metric: Metric, value: number | null): string {
  if (value === null) return "—";
  if (metric === "cost") return cost(value);
  if (metric === "tokens") return tokens(value);
  return value < 10_000 ? whole.format(Math.round(value)) : count.format(value);
}

export const formatCount = (value: number) => whole.format(value);

const short = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 3 });
/**
 * The approved mock's short figures for tiles and axes: "$70.0k", "$778", "1.65M", "282B".
 * Unknown reads as a dash, like `formatMetric`.
 */
export function formatShort(metric: Metric, value: number | null): string {
  if (value === null) return "—";
  const amount = Math.max(0, value);
  // The mock writes thousands in lower case: "911k", "18k".
  if (metric !== "cost") return short.format(amount).replace("K", "k");
  if (amount >= 1e6) return `$${(amount / 1e6).toFixed(1)}M`;
  if (amount >= 1e3) return `$${(amount / 1e3).toFixed(1)}k`;
  if (amount >= 100) return `$${Math.round(amount)}`;
  if (amount === 0) return "$0";
  return amount >= 1 ? `$${amount.toFixed(2)}` : cost(amount);
}
export const formatShare = (value: number) => percent.format(value);

/** "+12%", "−4%", or "no change"; null when there is nothing to compare with. */
export function formatDelta(value: number | null): string | null {
  if (value === null) return null;
  const rounded = Math.round(value * 100);
  if (rounded === 0) return "no change";
  return `${rounded > 0 ? "+" : "−"}${percent.format(Math.abs(value))}`;
}

const weekdayShort = new Intl.DateTimeFormat("en", { timeZone: "UTC", weekday: "short" });

/** A calendar day, or an instant read as its Zurich day, so it is the same date in every browser. */
export const calendarDay = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : zurichDay(value);
const noon = (value: string) => new Date(`${calendarDay(value)}T12:00:00Z`);
export const formatDay = (day: string) => formatMoment(noon(day), utc, { dateStyle: "short" });
export const formatWeekday = (day: string) => weekdayShort.format(noon(day));
const dayMonth = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
/** "5 May": a day-first short date for spans inside one line. */
export const formatDayMonth = (day: string) => dayMonth.format(noon(day));
export const formatMonth = (day: string, month: "long" | "short" = "long") =>
  new Intl.DateTimeFormat("en", { month, timeZone: "UTC" }).format(noon(day));

export const plural = (n: number, one: string, many: string) =>
  `${formatCount(n)} ${n === 1 ? one : many}`;
