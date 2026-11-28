import type { UsageSummaryGroup } from "../usage-overview-contract.ts";
import { formatCount, formatDayMonth, plural } from "./summary-format.ts";
import { formatShort } from "./summary-format.ts";
import {
  calendarDays,
  groupKey,
  stack,
  total,
  type Breakdown,
  type Calendar,
  type Metric,
  type Total,
} from "./summary-model.ts";

// What the By lab / By model table reads: one row per lab or model with every column the approved
// mock draws, and the words beside it. A lab the records never named is no row of its own; it is
// explained under the table, so no row ever stands for something that isn't a lab.

/** The mock's sparkline window: twelve weeks of Zurich days, today included. */
const sparkDays = 84;

/** Ranges the switch offers, which the title names as "last N days". */
const fixedRanges = new Set([7, 30, 90]);

/** "last 90 days" beside the title; a since-start window names its first day instead. */
export function rangeText(from: string, to: string) {
  const days = calendarDays(from, to).length;
  return fixedRanges.has(days) ? `last ${days} days` : `since ${formatDayMonth(from)}`;
}

/**
 * The sparkline's days and its column header. The last 12 weeks only when the range covers them;
 * a shorter range draws all of itself and the header names it, so a line never claims weeks the
 * answer doesn't hold.
 */
export function sparkWindow(from: string, to: string) {
  const days = calendarDays(from, to);
  if (days.length >= sparkDays) return { days: days.slice(-sparkDays), label: "Last 12 weeks" };
  return { days, label: days.length === 1 ? "Today" : `Last ${days.length} days` };
}

export interface TableRow {
  readonly key: string | null;
  readonly requests: number;
  readonly tokens: Total;
  readonly cost: Total;
  /** The metric the share column compares. */
  readonly selected: Total;
  /** Of every request in the answer, unnamed labs included; null when the metric is unknown. */
  readonly share: number | null;
  /** One value per sparkline day; null where that day lacks the metric. */
  readonly spark: readonly (number | null)[];
}

export interface Table {
  readonly rows: readonly TableRow[];
  /** Usage whose lab the records never named; only the lab breakdown sets it apart. */
  readonly unnamed: TableRow | null;
  readonly sparkLabel: string;
}

export function summaryTable(
  groups: readonly UsageSummaryGroup[],
  by: Breakdown,
  metric: Metric,
  calendar: Calendar,
): Table {
  const window = sparkWindow(calendar.from, calendar.to);
  const daily = stack(groups, by, metric, calendar);
  const inWindow = new Set(window.days);
  const sparkDaysShown = daily.days.filter((day) => inWindow.has(day.day));
  const all = total(groups, metric).value;
  const rows = daily.keys
    .map((key, index): TableRow => {
      const own = groups.filter((group) => groupKey(group, by) === key);
      const selected = total(own, metric);
      return {
        key,
        requests: total(own, "requests").value ?? 0,
        tokens: total(own, "tokens"),
        cost: total(own, "cost"),
        selected,
        share: selected.value === null || !all ? null : selected.value / all,
        spark: sparkDaysShown.map((day) => day.values[index] ?? null),
      };
    })
    .sort((a, b) => (b.selected.value ?? -1) - (a.selected.value ?? -1) || b.requests - a.requests);
  const unnamed = by === "provider" ? (rows.find((row) => row.key === null) ?? null) : null;
  return {
    rows: unnamed === null ? rows : rows.filter((row) => row !== unnamed),
    unnamed,
    sparkLabel: window.label,
  };
}

const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 0 });
const smallPercent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });

/** "41%"; a share under one percent keeps a decimal so a real sliver never reads as "0%". */
export const formatTableShare = (share: number) =>
  share > 0 && share < 0.01 ? smallPercent.format(share) : percent.format(share);

const unit: Record<Exclude<Metric, "requests">, string> = { cost: "est. cost", tokens: "tokens" };

/**
 * The note under the lab table for usage no lab row counts, ahead of the reasons the records give
 * for it ("153 failed before reaching a lab.").
 */
export function unnamedLabNote(row: TableRow, metric: Metric, reasons: string | null) {
  const figure =
    metric !== "requests" && row.selected.value !== null
      ? `, ${formatShort(metric, row.selected.value)} ${unit[metric]}`
      : "";
  return [`No lab row counts ${plural(row.requests, "request", "requests")}${figure}.`, reasons]
    .filter(Boolean)
    .join(" ");
}

/** What "≥" means in the table: totals that leave out requests without a price or token counts. */
export function partialTotalsNote(rows: readonly TableRow[]) {
  // Only totals the table shows with "≥": a known sum that leaves some requests out. A wholly
  // unknown total reads "—" and needs no note.
  const left = (total: Total) => (total.value === null ? 0 : total.missing);
  const unpriced = rows.reduce((sum, row) => sum + left(row.cost), 0);
  const uncounted = rows.reduce((sum, row) => sum + left(row.tokens), 0);
  const reasons = [
    unpriced > 0 ? `${formatCount(unpriced)} without a price` : null,
    uncounted > 0 ? `${formatCount(uncounted)} without token counts` : null,
  ].filter(Boolean);
  return reasons.length ? `≥ marks a total that leaves out requests: ${reasons.join(", ")}.` : null;
}
