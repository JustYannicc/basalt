import type { CapacityForecast, PoolCapacityHistory } from "../capacity-contract.ts";
import type { Result } from "../index.ts";
import type { PoolUsageSummaryResult } from "../usage-overview-contract.ts";
import { formatDayMonth, formatShare, plural } from "./summary-format.ts";
import { calendarDays, forecastFor, zurichDay } from "./summary-model.ts";

// The verdict in each lab's row of "Do we have enough accounts?". It is read from the capacity
// forecast the pool already computes, and from the usage forecast's own "too little use" rule;
// nothing here sets a threshold of its own.

const weekSeconds = 604_800;
const fiveHourSeconds = 18_000;
const hourMs = 3_600_000;
const dayMs = 24 * hourMs;

export type VerdictChip = "Tight" | "Covered" | "Learning" | "Not enough use" | "Unavailable";

export interface LabVerdict {
  readonly chip: VerdictChip;
  readonly tone: "ok" | "warn" | "muted";
  /** The bold first sentence beside the chip, when there is one to say. */
  readonly title: string | null;
  readonly text: string;
}

/** What the weekly figure knows: a share over the accounts it counts, and how many it can't. */
export interface WeeklyFacts {
  readonly left: number;
  readonly of: number;
  readonly share: number;
  readonly resetAt: string | null;
  /** Serving accounts with no weekly reading since their window last reset. */
  readonly unread: number;
}

const zurichWhen = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Zurich",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
/** "Mon 09:00", in Zurich time like the rest of the overview. */
export const whenText = (at: string | number) => zurichWhen.format(new Date(at)).replace(",", "");

/** Limit refusals in the answered range: how often, on how many days, and from when to when. */
export function limitRefusals(summary: PoolUsageSummaryResult | undefined, lab: string) {
  if (summary === undefined) return null;
  const days = new Map<string, number>();
  for (const group of summary.daily)
    if (group.provider === lab)
      for (const bucket of group.buckets)
        if (bucket.limited > 0) {
          const day = zurichDay(bucket.at);
          days.set(day, (days.get(day) ?? 0) + bucket.limited);
        }
  if (days.size === 0) return null;
  const sorted = [...days.keys()].sort();
  return {
    count: [...days.values()].reduce((sum, value) => sum + value, 0),
    days: days.size,
    first: sorted[0]!,
    last: sorted.at(-1)!,
  };
}

function refusalText(refusals: ReturnType<typeof limitRefusals>, name: string) {
  if (refusals === null) return null;
  const span =
    refusals.first === refusals.last
      ? formatDayMonth(refusals.first)
      : `${formatDayMonth(refusals.first)} – ${formatDayMonth(refusals.last)}`;
  return `From history: ${name} hit a limit ${plural(refusals.count, "time", "times")} on ${plural(refusals.days, "day", "days")} (${span}).`;
}

// The usage forecast calls a lab too little used below this many requests in its last 30 days
// (src/pool/usage-forecast.ts); the sentence states that rule rather than another window's count.
const enoughUse = { requests: 1000, days: 30 };

function notEnoughUseText(summary: PoolUsageSummaryResult, lab: string) {
  const days = calendarDays(summary.from, summary.to);
  if (days.length < enoughUse.days)
    return `Fewer than ${plural(enoughUse.requests, "request", "requests")} in the last ${enoughUse.days} days.`;
  const recent = new Set(days.slice(-enoughUse.days));
  const requests = summary.daily
    .filter((group) => group.provider === lab)
    .flatMap((group) => group.buckets)
    .filter((bucket) => recent.has(zurichDay(bucket.at)))
    .reduce((sum, bucket) => sum + bucket.requests, 0);
  return `${plural(requests, "request", "requests")} in the last ${enoughUse.days} days.`;
}

// The server's MIN_PATTERN_WEEKS: a weekly forecast needs this many completed weeks of readings.
const patternWeeks = 2;

/**
 * What an unestimated forecast waits for, in plain words. The pool sends each reason as its own
 * sentence (src/pool/capacity/overview.ts `reasonText`); older replies send the bare code.
 */
const waits: Record<string, string> = {
  "An account balance is missing, or its limit reset since it was read.":
    "a reading from every account",
  "Some hours have too little comparable coverage to train the forecast.":
    "a full week of readings without gaps",
  "Some account readings are missing from the demand history.": "readings that cover every account",
  "The current week is still in progress.": "this week to finish",
  "A usable account has no observed reset time.": "every account's reset time",
  "An account cannot currently serve requests.": "every account to serve again",
  "There are not enough held-out weeks to check the forecast yet.":
    "more weeks of readings to check the forecast against",
  "An active account has no observed quota-window inventory.": "a limit reading from every account",
  "missing-account-reading": "a reading from every account",
  "history-gap": "a full week of readings without gaps",
  "partial-account-coverage": "readings that cover every account",
  "incomplete-current-week": "this week to finish",
  "missing-reset-time": "every account's reset time",
  "unhealthy-account": "every account to serve again",
  "backtest-insufficient": "more weeks of readings to check the forecast against",
  "unobserved-account-window": "a limit reading from every account",
};
export const waitReasons = Object.keys(waits);

/** What an unestimated forecast still waits for, from the forecast's own state. */
export function waitingFor(forecasts: readonly CapacityForecast[]) {
  if (forecasts.length === 0)
    return `Waiting for limit readings: the forecast starts after ${patternWeeks} full weeks of them.`;
  const weeks = Math.max(...forecasts.map((entry) => entry.history.completedWeeks));
  if (weeks < patternWeeks) {
    const more = patternWeeks - weeks;
    return `Waiting for ${more === 1 ? "1 more full week" : `${more} more full weeks`} of limit readings; ${weeks} of ${patternWeeks} so far.`;
  }
  const reasons = forecasts.flatMap((entry) => entry.reasons);
  const known = reasons.find((entry) => entry in waits);
  const so = `${plural(weeks, "full week", "full weeks")} of readings so far.`;
  if (known !== undefined) return `Waiting for ${waits[known]}; ${so}`;
  // A reason this page has no wording for is the pool's own sentence, which is already plain.
  return reasons[0] === undefined ? so : `${reasons[0]} ${so}`;
}

const forecastsOf = (history: PoolCapacityHistory, lab: string, seconds: number) =>
  history.forecasts.filter((entry) => entry.provider === lab && entry.windowSeconds === seconds);

const horizonDays = (forecast: CapacityForecast, to: number) => {
  const last = forecast.points.at(-1);
  return last === undefined ? null : Math.max(1, Math.round((last.at + hourMs - to) / dayMs));
};

/**
 * - Tight: a forecast projects a run-out, or every serving account read 0 left this week.
 * - Covered: every weekly forecast for the lab is estimated and projects no run-out.
 * - Not enough use: no estimate, and the usage forecast says the lab is too little used.
 * - Unavailable: a forecast exists but its own state says an input is missing, the limits
 *   couldn't be read at all, or accounts that couldn't be read could still decide the answer.
 * - Learning: too few completed weeks yet, with how many more.
 */
export function labVerdict(input: {
  lab: string;
  /** The lab's product name for the history sentence, e.g. "Claude". */
  name: string;
  weekly: WeeklyFacts | null;
  capacity: Result<PoolCapacityHistory> | undefined;
  summary: PoolUsageSummaryResult | undefined;
  /** The usage read failed, so no capacity read will follow it. */
  failed: boolean;
  /** The page's clock: a run-out already past is the last reading's expectation, not a fact. */
  now: number;
  /**
   * Accounts withheld on this load because a read it needed failed. Serving or not, they may well
   * have room, so no answer that rests on their figures can be given for this load.
   */
  unreadable?: number;
  /** Shown serving accounts with no weekly reading, when `weekly` is null. */
  unread?: number;
  /** Accounts this viewer may not read: whether they serve, or have room, isn't shown. */
  notShown?: number;
}): LabVerdict | null {
  const { lab, weekly, capacity, summary } = input;
  const unreadable = input.unreadable ?? 0;
  const notShown = input.notShown ?? 0;
  const unread = weekly?.unread ?? input.unread ?? 0;
  // No "just now": nothing re-reads on a timer, so this can stay on screen long after the check.
  const lost =
    unreadable === 0
      ? null
      : `${plural(unreadable, "account", "accounts")} couldn't be read on the last check`;
  const history = refusalText(limitRefusals(summary, lab), input.name);
  const withHistory = (text: string) =>
    [text, lost === null ? null : `${lost}.`, history]
      .filter((part): part is string => part !== null && part !== "")
      .join(" ");
  // Only "every serving account read 0 left" rests on the figures this page reads. Every other
  // answer is the pool's forecast, made from the pool's own readings, which this viewer's reads
  // never change. So failed reads leave the answer unknown while that one could still be it
  // (nothing else is unread or not shown, and every serving account that was read has 0 left),
  // unless the forecast's own answer is Tight as well.
  const unknown: LabVerdict | null =
    unreadable > 0 && unread === 0 && notShown === 0 && (weekly === null || weekly.left === 0)
      ? {
          chip: "Unavailable",
          tone: "muted",
          title: null,
          text: [`${lost}, so ${input.name}'s answer isn't known.`, history]
            .filter((part): part is string => part !== null)
            .join(" "),
        }
      : null;
  // "Every serving account" can't be claimed while an account's state isn't shown.
  if (
    weekly !== null &&
    weekly.unread === 0 &&
    unreadable === 0 &&
    notShown === 0 &&
    weekly.of > 0 &&
    weekly.left === 0
  )
    return {
      chip: "Tight",
      tone: "warn",
      title: "Weekly limit used up.",
      text: withHistory(weekly.resetAt === null ? "" : `Back ${whenText(weekly.resetAt)}.`),
    };
  const limitsUnread: LabVerdict = {
    chip: "Unavailable",
    tone: "muted",
    title: null,
    text: "Limits couldn't be read just now.",
  };
  if (capacity === undefined) return input.failed ? (unknown ?? limitsUnread) : null;
  if (!capacity.ok) return unknown ?? limitsUnread;
  // A lab-wide share would rest on the accounts that couldn't be read.
  const left =
    weekly === null || unreadable > 0
      ? null
      : `${formatShare(weekly.share)} of the weekly limit left.`;
  const week = forecastsOf(capacity.value, lab, weekSeconds);
  const short = forecastsOf(capacity.value, lab, fiveHourSeconds);
  const runOut = [...week, ...short]
    .filter((entry) => entry.status === "estimated" && entry.runsOutAt !== null)
    .sort((a, b) => a.runsOutAt! - b.runsOutAt!)[0];
  if (runOut) {
    const when = whenText(runOut.runsOutAt!);
    const passed = runOut.runsOutAt! <= input.now;
    const five = runOut.windowSeconds === fiveHourSeconds;
    return {
      chip: "Tight",
      tone: "warn",
      title: left,
      text: withHistory(
        passed
          ? `${five ? "The 5-hour limit was expected" : "Expected"} to run out ~${when} by the last reading; not confirmed.`
          : `${five ? "The 5-hour limit is projected" : "Projected"} to run out ~${when}.`,
      ),
    };
  }
  if (unknown !== null) return unknown;
  if (week.length > 0 && week.every((entry) => entry.status === "estimated")) {
    const days = horizonDays(week[0]!, capacity.value.to);
    return {
      chip: "Covered",
      tone: "ok",
      title: left,
      text: withHistory(
        days === null
          ? "No run-out projected."
          : `No run-out projected in the next ${plural(days, "day", "days")}.`,
      ),
    };
  }
  const usage = summary && forecastFor(summary.forecasts, lab, "requests");
  if (usage?.status === "unavailable" && usage.reason === "insufficient-use" && summary)
    return {
      chip: "Not enough use",
      tone: "muted",
      title: null,
      text: withHistory(notEnoughUseText(summary, lab)),
    };
  const waiting = waitingFor(week);
  if (week.some((entry) => entry.status !== "learning"))
    return { chip: "Unavailable", tone: "muted", title: null, text: withHistory(waiting) };
  return { chip: "Learning", tone: "muted", title: null, text: withHistory(waiting) };
}
