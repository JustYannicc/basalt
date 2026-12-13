import type { PoolCapacityHistory } from "../capacity-contract.ts";
import type { Account, PoolView } from "../contract.ts";
import type { Result } from "../index.ts";
import type { PoolUsageSummaryResult } from "../usage-overview-contract.ts";
import { accountWindows, resetSummary, resetSummaryText } from "./account-limits.ts";
import { capacityInputs, inspection } from "./account-view.ts";
import { planName } from "./capacity-model.ts";
import { heldReading, supportedLimitWindows } from "./capacity-support.ts";
import { labVerdict, type LabVerdict } from "./enough-verdict.ts";
import { isServing, labHealth, type LabHealth } from "./lab-health.ts";
import { labName } from "./lab-name.ts";
import { labAccounts } from "./overview-accounts.ts";
import { readingOverdueMs } from "../reading-cadence.ts";
import { duration } from "./usage.ts";

// One row per lab for "Do we have enough accounts?". Units are accounts' worth: each account's
// window counts as one, so plan multiples never surface. Every figure is a reading held until its
// window resets, or a forecast the pool already has; where neither says anything, the row says so
// in plain words. A reading's age is shown, never used: the collector re-reads idle accounts only
// once their reading is due, so any age cut-off would flip the verdict in every cycle.

const weekSeconds = 604_800;
const fiveHourSeconds = 18_000;

export interface LabWindow {
  /** Accounts' worth left: each counted account's share of its window, summed. */
  readonly left: number;
  /** Accounts the sum covers. */
  readonly of: number;
  readonly share: number;
  /** When the oldest counted reading was taken, so a late one can say its age. */
  readonly readAt: number | null;
}

export interface EnoughRow {
  readonly lab: string;
  readonly accounts: number;
  readonly plans: readonly string[];
  readonly health: LabHealth | null;
  readonly resets: string | null;
  /** Accounts in the lab shown to this viewer that can't serve now, so none of their windows count. */
  readonly notServing: number;
  /** Serving accounts with no weekly reading since their window last reset. */
  readonly unread: number;
  /** Accounts withheld on this load because a read it needed failed: serving or not, unknown. */
  readonly unreadable: number;
  /** Accounts this viewer may not read, so whether they serve isn't shown: counted on neither side. */
  readonly notShown: number;
  readonly weekly:
    | (LabWindow & { readonly resetAt: string | null; readonly resets: number })
    | null;
  readonly fiveHour: LabWindow | null;
  /** Serving accounts, so a 5-hour share over fewer of them says how many it covers. */
  readonly serving: number;
  /** A plan in the lab has a 5-hour limit, so a missing share is unread rather than absent. */
  readonly fiveHourExpected: boolean;
  readonly verdict: LabVerdict | null;
}

/** The account's own windows of one length whose last reading still holds. */
const windowsOf = (account: Account, seconds: number, now: number) =>
  accountWindows(account).windows.filter(
    (window) => window.windowSeconds === seconds && heldReading(window, now),
  );

function windowSum(accounts: readonly Account[], seconds: number, now: number) {
  let left = 0;
  let of = 0;
  let readAt: number | null = null;
  const resets: string[] = [];
  for (const account of accounts) {
    const windows = windowsOf(account, seconds, now);
    if (windows.length === 0) continue;
    // An account reports one window per length; a second would be a model's, filtered above.
    const window = windows[0]!;
    left += Math.max(0, Math.min(1, window.remainingRatio!));
    of += 1;
    const observed = Date.parse(window.observedAt ?? "");
    if (Number.isFinite(observed)) readAt = Math.min(readAt ?? observed, observed);
    if (window.resetAt !== null && Number.isFinite(Date.parse(window.resetAt)))
      resets.push(window.resetAt);
  }
  resets.sort((a, b) => Date.parse(a) - Date.parse(b));
  return of === 0 ? null : { left, of, share: left / of, readAt, resets };
}

/** Labs with accounts in the pool, most accounts first. Counts come from the pool view alone. */
export function enoughRows(
  view: PoolView,
  capacity: Result<PoolCapacityHistory> | undefined,
  summary: PoolUsageSummaryResult | undefined,
  now: number,
  /** The usage read failed, so the verdicts won't get a capacity answer to wait for. */
  failed = false,
): EnoughRow[] {
  const labs = [...new Set(labAccounts(view, null).map((account) => account.provider))];
  return labs
    .map((lab) => {
      const members = labAccounts(view, lab);
      // A source that withholds inspection lends the page no plan or window.
      const readable = capacityInputs(members);
      // Serving is judged on the account itself: its pool state and the host's current check. An
      // account this viewer may not read has no state shown to judge, so it counts on neither side.
      const withheld = members.map((member) => inspection(member).kind === "withheld");
      const active = readable.filter((_, index) => !withheld[index] && isServing(members[index]!));
      const week = windowSum(active, weekSeconds, now);
      const short = windowSum(active, fiveHourSeconds, now);
      const resets = resetSummary({ ...view, accounts: members }, now);
      const unread = active.length - (week?.of ?? 0);
      const unreadable = members.filter(
        (member, index) => withheld[index] && member.viewUnavailable === true,
      ).length;
      const notShown = withheld.filter(Boolean).length - unreadable;
      const weekly =
        week === null
          ? null
          : {
              left: week.left,
              of: week.of,
              share: week.share,
              readAt: week.readAt,
              resetAt: week.resets[0] ?? null,
              resets: week.resets.length,
            };
      const provider = view.providers.find((entry) => entry.id === lab)?.name;
      return {
        lab,
        accounts: members.length,
        plans: [
          ...new Set(
            readable.flatMap((account) =>
              account.plan === null || inspection(account).kind === "withheld"
                ? []
                : [planName(account.plan, lab)],
            ),
          ),
        ],
        health: labHealth(members),
        resets: resets.parts.length === 0 ? null : resetSummaryText(resets),
        notServing: members.length - active.length - withheld.filter(Boolean).length,
        unread,
        unreadable,
        notShown,
        weekly,
        fiveHour:
          short === null
            ? null
            : { left: short.left, of: short.of, share: short.share, readAt: short.readAt },
        serving: active.length,
        fiveHourExpected:
          readable.some((account) =>
            // The catalog is read as of the capacity answer's own end, like the forecast.
            supportedLimitWindows(
              account,
              capacity?.ok ? capacity.value.allowanceCatalog : undefined,
              capacity?.ok ? capacity.value.to : now,
            ).includes(fiveHourSeconds),
          ) ||
          (capacity?.ok === true &&
            capacity.value.points.some(
              (point) => point.provider === lab && point.windowSeconds === fiveHourSeconds,
            )),
        verdict: labVerdict({
          lab,
          name: provider ?? labName(view.providers, lab),
          weekly: weekly === null ? null : { ...weekly, unread },
          capacity,
          summary,
          failed,
          now,
          unreadable,
          unread,
          notShown,
        }),
      };
    })
    .sort((a, b) => b.accounts - a.accounts || a.lab.localeCompare(b.lab));
}

/** "1.9 of 3" and "accounts' weekly left"; the label says "serving" only when some aren't. */
export function weeklyText(
  row: Pick<EnoughRow, "weekly" | "notServing"> & {
    readonly unreadable?: number;
    readonly notShown?: number;
  },
) {
  const weekly = row.weekly!;
  const left = weekly.left.toFixed(weekly.left < 1 ? 2 : 1);
  const noun = weekly.of === 1 ? "account's" : "accounts'";
  const partial = row.notServing + (row.unreadable ?? 0) + (row.notShown ?? 0) > 0;
  return {
    amount: `${left} of ${weekly.of}`,
    label: `${partial ? `serving ${noun}` : noun} weekly left`,
  };
}

/** The weekly cell of a lab with no weekly figure: why, when its accounts say. */
export function missingWeeklyText(row: EnoughRow) {
  return row.notServing === shownCount(row) || row.unreadable > 0 || row.notShown > 0
    ? uncountedText(row)
    : "No weekly reading";
}

const shownCount = (
  row: Pick<EnoughRow, "accounts"> & { readonly unreadable?: number; readonly notShown?: number },
) => row.accounts - (row.unreadable ?? 0) - (row.notShown ?? 0);

/** Why some accounts don't count toward the weekly figure, or null when all do. */
export function uncountedText(
  row: Pick<EnoughRow, "accounts" | "notServing" | "unread"> & {
    readonly unreadable?: number;
    readonly notShown?: number;
  },
) {
  const unreadable = row.unreadable ?? 0;
  const notShown = row.notShown ?? 0;
  const unread = row.unread;
  // Serving is counted among the accounts shown to this viewer, never among the ones that aren't.
  const shown = shownCount(row);
  const parts = [
    row.notServing > 0 &&
      (row.notServing === shown
        ? shown === 1
          ? row.accounts === 1
            ? "It isn't serving"
            : "1 isn't serving"
          : `None of ${shown} is serving`
        : `${row.notServing} of ${shown} ${row.notServing === 1 ? "isn't" : "aren't"} serving`),
    unreadable > 0 && `${unreadable} couldn't be read`,
    notShown > 0 && `${notShown} not shown to you`,
    unread > 0 && `${unread} ${unread === 1 ? "has" : "have"} no weekly reading`,
  ].filter((part): part is string => typeof part === "string");
  return parts.length === 0 ? null : parts.join(" · ");
}

/** "read 3h ago" once the collector is late on a reading; nothing while it is on time. */
export function readAgeText(at: number | null, now: number) {
  return at !== null && now - at >= readingOverdueMs ? `read ${duration(now - at)} ago` : null;
}
