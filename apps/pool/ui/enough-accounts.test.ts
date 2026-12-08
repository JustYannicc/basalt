import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decodeSelectedAccountView, type SelectedAccountView } from "apps";
import type { CapacityForecast, PoolCapacityHistory } from "../capacity-contract.ts";
import type { Account, PoolView } from "../contract.ts";
import type { UsageForecast } from "../usage-forecast-contract.ts";
import type { PoolUsageSummaryResult, UsageSummaryGroup } from "../usage-overview-contract.ts";
import { quotaCollectInterval, readingOverdueMs } from "../reading-cadence.ts";
import {
  enoughRows,
  missingWeeklyText,
  readAgeText,
  uncountedText,
  weeklyText,
} from "./enough-accounts.ts";
import { labVerdict, limitRefusals, waitingFor, waitReasons } from "./enough-verdict.ts";
import { healthText, isServing, labHealth } from "./lab-health.ts";
import { accountsInPoolText, labAccounts } from "./overview-accounts.ts";
import { defaultRange } from "./summary-model.ts";

const now = Date.parse("2026-11-26T10:00:00Z");
const minute = 60_000;
const hour = 60 * minute;

type Member = Account & { nativeView?: SelectedAccountView };
const seat = (id: string, provider: string, weekly: number | null, extra: Partial<Member> = {}) =>
  ({
    id,
    nativeAccountId: `acc_${id}`,
    provider,
    label: `${id}@pool.example`,
    plan: "Max 20x",
    state: "active",
    message: null,
    windows: [
      {
        id: `${id}-weekly`,
        label: "Weekly",
        remainingRatio: weekly,
        resetAt: new Date(now + (id.length + 30) * hour).toISOString(),
        windowSeconds: 604_800,
        observedAt: new Date(now - 60_000).toISOString(),
      },
      {
        id: `${id}-5h`,
        label: "5 hours",
        remainingRatio: 0.8,
        resetAt: new Date(now + 2 * hour).toISOString(),
        windowSeconds: 18_000,
        observedAt: new Date(now - 60_000).toISOString(),
      },
    ],
    observedAt: new Date(now - 60_000).toISOString(),
    freshness: "fresh",
    readingFailed: false,
    nextReadAt: null,
    earliestResetAt: null,
    bankedResets: null,
    ...extra,
  }) satisfies Member;

const view = (accounts: readonly Member[]): PoolView =>
  ({
    isOwner: true,
    providers: [{ id: "claude", name: "Claude" }],
    accounts,
  }) as unknown as PoolView;

const health = (id: string, ...checks: (readonly [string, boolean])[]): SelectedAccountView =>
  decodeSelectedAccountView({
    state: "available",
    account: { id: `acc_${id}`, label: `${id}@source.example`, method: "oauth" },
    sourceApp: { id: "provider-app", version: "1.0.0", name: "Provider" },
    health: {
      account: `acc_${id}`,
      info: null,
      infoCheckedAt: null,
      apps: checks.map(([status, current], index) => ({
        app: `app_provider${index}`,
        checkable: true,
        check: { status, checkedAt: "2026-11-26T09:00:00Z", current },
      })),
    },
    canInspect: true,
    observations: null,
  });

const forecast = (extra: Partial<CapacityForecast>): CapacityForecast => ({
  provider: "claude",
  windowSeconds: 604_800,
  mode: null,
  unit: { id: "unit", label: "unit" },
  status: "learning",
  reasons: [],
  history: { expectedHours: 0, observedHours: 0, coverage: 0, completedWeeks: 0 },
  backtest: null,
  residualCalibration: null,
  classification: null,
  streak: 0,
  recurringPeak: null,
  points: [],
  runsOutAt: null,
  busyRunsOutAt: null,
  ordinary: null,
  busy: null,
  bankedAvailable: null,
  ...extra,
});
const weeks = (completedWeeks: number) => ({ ...forecast({}).history, completedWeeks });

const capacity = (forecasts: readonly CapacityForecast[]) =>
  ({
    ok: true,
    value: {
      from: now - 90 * 24 * hour,
      to: now,
      readAt: now,
      trackingSince: null,
      completedWeeks: 0,
      points: [],
      forecasts,
      refillEvents: [],
      estimate: { status: "learning", reason: "" },
    } satisfies PoolCapacityHistory,
  }) as const;

const bucket = (at: string, requests: number, limited = 0) => ({
  at,
  end: at,
  partial: false,
  requests,
  failed: limited,
  limited,
  details: null,
});

const summary = (
  daily: readonly UsageSummaryGroup[],
  usage: Record<string, UsageForecast> = {},
  from = "2026-08-28T22:00:00.000Z",
): PoolUsageSummaryResult =>
  ({
    from,
    to: "2026-11-26T10:00:00.000Z",
    daily,
    forecasts: {
      calculatedAt: "2026-11-26T10:00:00.000Z",
      timezone: "Europe/Zurich",
      basis: "recorded-usage",
      warnings: [],
      series: Object.entries(usage).map(([provider, requests]) => ({
        provider,
        requests,
        tokens: requests,
        apiEstimate: requests,
        excluded: { tokens: 0, apiEstimate: 0 },
      })),
    },
  }) as unknown as PoolUsageSummaryResult;

const verdict = (
  input: Partial<Parameters<typeof labVerdict>[0]> &
    Pick<Parameters<typeof labVerdict>[0], "capacity">,
) =>
  labVerdict({
    lab: "claude",
    name: "Claude",
    weekly: null,
    summary: summary([]),
    failed: false,
    now,
    ...input,
  });

const weekly = { left: 1.2, of: 3, share: 0.4, resetAt: null, unread: 0 };

test("the App tab opens on 90 days, like the approved mock", () => {
  assert.deepEqual(defaultRange, { kind: "days", days: 90 });
});

test("one account count for every section, and loading never reads as none", () => {
  const pool = view([seat("a", "claude", 0.5), seat("b", "claude", 0.5), seat("c", "codex", 1)]);
  assert.equal(accountsInPoolText(undefined, "claude"), null);
  assert.equal(accountsInPoolText(pool, "claude"), "2 accounts in pool");
  assert.equal(accountsInPoolText(pool, "xai"), "No account in pool");
  const rows = enoughRows(pool, undefined, undefined, now);
  for (const row of rows) assert.equal(row.accounts, labAccounts(pool, row.lab).length);
  assert.deepEqual(
    rows.map((row) => [row.lab, row.accounts]),
    [
      ["claude", 2],
      ["codex", 1],
    ],
  );
});

test("weekly left is accounts' worth, and accounts that can't count say why", () => {
  const pool = view([
    seat("one", "claude", 0.9),
    seat("two", "claude", 0.6),
    seat("three", "claude", 0.4),
  ]);
  const [all] = enoughRows(pool, undefined, undefined, now);
  assert.ok(all?.weekly);
  assert.deepEqual(weeklyText(all), { amount: "1.9 of 3", label: "accounts' weekly left" });
  assert.equal(uncountedText(all), null);
  assert.equal(all.weekly.resets, 3);
  assert.equal(all.weekly.resetAt, pool.accounts[0]!.windows[0]!.resetAt);
  assert.equal(Math.round((all.fiveHour?.share ?? 0) * 100), 80);
  // A signed-out account isn't serving; an account with no weekly share isn't read.
  const [partial] = enoughRows(
    view([
      seat("one", "claude", 0.6),
      seat("two", "claude", 0.4, { credentialFailure: "unauthorized" }),
      seat("three", "claude", null),
    ]),
    undefined,
    undefined,
    now,
  );
  assert.ok(partial?.weekly);
  assert.deepEqual(weeklyText(partial), {
    amount: "0.60 of 1",
    label: "serving account's weekly left",
  });
  assert.equal(uncountedText(partial), "1 of 3 isn't serving · 1 has no weekly reading");
  // Missing readings alone never call the counted accounts "serving" ones.
  const [unread] = enoughRows(
    view([seat("one", "claude", 0.6), seat("three", "claude", null)]),
    undefined,
    undefined,
    now,
  );
  assert.deepEqual(weeklyText(unread!), { amount: "0.60 of 1", label: "account's weekly left" });
  // A source that withholds inspection lends no window or plan.
  const [withheld] = enoughRows(
    view([seat("hidden", "claude", 0.7, { nativeAccountId: null })]),
    undefined,
    undefined,
    now,
  );
  assert.equal(withheld?.weekly, null);
  assert.deepEqual(withheld?.plans, []);
});

test("an account the host's current check refused doesn't serve, so the row and its chip agree", () => {
  const signedOut = seat("c", "claude", 0.4, {
    nativeView: health("c", ["credentials_rejected", true]),
  });
  assert.equal(isServing(signedOut), false);
  assert.equal(
    isServing(
      seat("d", "claude", 0.4, { nativeView: health("d", ["credentials_rejected", false]) }),
    ),
    true,
  );
  const [row] = enoughRows(
    view([
      seat("a", "claude", 0.6, { nativeView: health("a", ["healthy", true]) }),
      seat("b", "claude", 0.4, { nativeView: health("b", ["healthy", true]) }),
      signedOut,
    ]),
    undefined,
    undefined,
    now,
  );
  assert.ok(row?.weekly);
  assert.equal(healthText(row.health!), "1 needs sign-in");
  assert.deepEqual(weeklyText(row), { amount: "1.0 of 2", label: "serving accounts' weekly left" });
  assert.equal(uncountedText(row), "1 of 3 isn't serving");
  // A lab whose every account is refused says so instead of "no reading".
  const [none] = enoughRows(view([signedOut]), undefined, undefined, now);
  assert.equal(none?.weekly, null);
  assert.equal(uncountedText(none!), "It isn't serving");
});

test("the health chip follows the Accounts list: current before outdated, withheld left out", () => {
  const healthy = ["a", "b"].map((id) =>
    seat(id, "x", 1, { nativeView: health(id, ["healthy", true]) }),
  );
  assert.equal(healthText(labHealth(healthy.slice(0, 1))!), "Healthy");
  assert.equal(healthText(labHealth(healthy)!), "All healthy");
  // An outdated failure never outranks a current healthy check.
  const mixed = seat("m", "x", 1, {
    nativeView: health("m", ["check_failed", false], ["healthy", true]),
  });
  assert.equal(healthText(labHealth([mixed])!), "Healthy");
  // An outdated check alone reads as not rechecked, never as a current problem.
  const stale = seat("s", "x", 1, { nativeView: health("s", ["credentials_rejected", false]) });
  assert.equal(healthText(labHealth([...healthy, stale])!), "2 healthy · 1 not rechecked");
  const problem = seat("p", "x", 1, { nativeView: health("p", ["credentials_rejected", true]) });
  assert.deepEqual(labHealth([...healthy, problem]), {
    kind: "problem",
    count: 1,
    signIn: true,
    account: "acc_p",
  });
  const failing = [seat("f", "x", 1, { nativeView: health("f", ["check_failed", true]) }), problem];
  assert.equal(healthText(labHealth(failing)!), "2 need attention");
  // An account whose health the source withholds is neither healthy nor unchecked.
  assert.equal(healthText(labHealth([...healthy, seat("w", "x", 1)])!), "2 healthy");
  assert.equal(labHealth([seat("w", "x", 1)]), null);
});

test("Learning says what it waits for, in the pool's own sentences as they arrive", () => {
  assert.equal(
    waitingFor([]),
    "Waiting for limit readings: the forecast starts after 2 full weeks of them.",
  );
  assert.equal(
    waitingFor([forecast({ history: weeks(1) })]),
    "Waiting for 1 more full week of limit readings; 1 of 2 so far.",
  );
  assert.equal(
    waitingFor([
      forecast({
        status: "unavailable",
        reasons: ["An account balance is missing, or its limit reset since it was read."],
        history: weeks(3),
      }),
    ]),
    "Waiting for a reading from every account; 3 full weeks of readings so far.",
  );
  // A sentence this page has no wording for is shown as the pool wrote it.
  assert.equal(
    waitingFor([forecast({ reasons: ["Demand reached an account limit."], history: weeks(2) })]),
    "Demand reached an account limit. 2 full weeks of readings so far.",
  );
  assert.deepEqual(verdict({ capacity: capacity([forecast({ history: weeks(1) })]) }), {
    chip: "Learning",
    tone: "muted",
    title: null,
    text: "Waiting for 1 more full week of limit readings; 1 of 2 so far.",
  });
});

test("every reason sentence the page words differently is one the pool really sends", () => {
  const source = readFileSync(
    new URL("../../../src/pool/capacity/overview.ts", import.meta.url),
    "utf8",
  );
  for (const reason of waitReasons.filter((entry) => entry.includes(" ")))
    assert.ok(source.includes(JSON.stringify(reason)), `The pool no longer sends: ${reason}`);
});

test("the verdict follows the capacity forecast and never invents a threshold", () => {
  assert.equal(verdict({ capacity: undefined, weekly }), null);
  const tight = verdict({
    weekly,
    capacity: capacity([
      forecast({ status: "estimated", runsOutAt: Date.parse("2026-11-27T17:00:00Z") }),
    ]),
  });
  assert.deepEqual(
    [tight?.chip, tight?.title, tight?.text],
    ["Tight", "40% of the weekly limit left.", "Projected to run out ~Fri 18:00."],
  );
  const covered = verdict({
    weekly,
    capacity: capacity([
      forecast({
        status: "estimated",
        points: [{ at: now + 71 * hour, median: 1, low: 1, high: 1, busy: 1 }],
      }),
    ]),
  });
  assert.deepEqual(
    [covered?.chip, covered?.text],
    ["Covered", "No run-out projected in the next 3 days."],
  );
  // One estimated cohort beside another the forecast couldn't size is not "Covered".
  const mixedCohorts = verdict({
    weekly,
    capacity: capacity([
      forecast({ status: "estimated" }),
      forecast({ status: "unavailable", history: weeks(3), reasons: ["unknown-account-weight"] }),
    ]),
  });
  assert.equal(mixedCohorts?.chip, "Unavailable");
  // A forecast whose own state says an input is missing is not "Learning".
  const missing = verdict({
    capacity: capacity([
      forecast({
        status: "unavailable",
        history: weeks(3),
        reasons: ["An account balance is missing, or its limit reset since it was read."],
      }),
    ]),
  });
  assert.deepEqual(
    [missing?.chip, missing?.text],
    ["Unavailable", "Waiting for a reading from every account; 3 full weeks of readings so far."],
  );
  const out = verdict({
    weekly: { ...weekly, left: 0, share: 0, resetAt: "2026-11-30T08:00:00Z" },
    capacity: capacity([]),
  });
  assert.deepEqual(
    [out?.chip, out?.title, out?.text],
    ["Tight", "Weekly limit used up.", "Back Mon 09:00."],
  );
  // Used up only when every serving account was read.
  const unread = verdict({
    weekly: { ...weekly, left: 0, share: 0, unread: 2 },
    capacity: capacity([]),
  });
  assert.equal(unread?.chip, "Learning");
  const failed = verdict({
    weekly,
    capacity: { ok: false, error: "backend_unavailable", message: "raw" },
  });
  assert.deepEqual(
    [failed?.chip, failed?.text],
    ["Unavailable", "Limits couldn't be read just now."],
  );
  // A failed usage read gets no capacity answer, so the verdict stops waiting for one.
  assert.equal(verdict({ capacity: undefined, failed: true })?.chip, "Unavailable");
});

// A run-out is the last reading's own instant. Once it has passed with nothing new read, the row
// says that reading expected it, not that it happened: a number crossing a line, not an age rule.
test("a run-out that has already passed is the last reading's expectation, not a confirmed one", () => {
  const runsOutAt = Date.parse("2026-11-26T08:00:00Z");
  const of = (windowSeconds: number, at: number) =>
    verdict({
      weekly,
      now: at,
      capacity: capacity([forecast({ status: "estimated", windowSeconds, runsOutAt })]),
    });
  assert.deepEqual(
    [of(604_800, runsOutAt - hour)?.chip, of(604_800, runsOutAt - hour)?.text],
    ["Tight", "Projected to run out ~Thu 09:00."],
  );
  assert.deepEqual(
    [of(604_800, runsOutAt + hour)?.chip, of(604_800, runsOutAt + hour)?.text],
    ["Tight", "Expected to run out ~Thu 09:00 by the last reading; not confirmed."],
  );
  assert.equal(
    of(18_000, runsOutAt + hour)?.text,
    "The 5-hour limit was expected to run out ~Thu 09:00 by the last reading; not confirmed.",
  );
});

test("too little use states the forecast's own 30-day rule, and refusals come from history", () => {
  const daily = [
    {
      provider: "xai",
      countsOnly: false,
      buckets: [bucket("2026-09-01T10:00:00Z", 2_000), bucket("2026-11-20T10:00:00Z", 83)],
    },
    {
      provider: "claude",
      countsOnly: false,
      buckets: [
        bucket("2026-10-15T10:00:00Z", 900, 20),
        bucket("2026-10-16T10:00:00Z", 800),
        bucket("2026-11-08T10:00:00Z", 700, 7),
      ],
    },
  ] as unknown as UsageSummaryGroup[];
  const insufficient: UsageForecast = {
    status: "unavailable",
    reason: "insufficient-use",
    comparableWeeks: 0,
    calculatedAt: "2026-11-26T10:00:00Z",
  };
  // Over 90 days the count covers only the last 30, the forecast's own window.
  assert.deepEqual(
    verdict({
      lab: "xai",
      name: "Grok",
      capacity: capacity([]),
      summary: summary(daily, { xai: insufficient }),
    }),
    {
      chip: "Not enough use",
      tone: "muted",
      title: null,
      text: "83 requests in the last 30 days.",
    },
  );
  // A range shorter than 30 days can't count them, so it states the rule.
  assert.equal(
    verdict({
      lab: "xai",
      capacity: capacity([]),
      summary: summary(daily, { xai: insufficient }, "2026-11-19T23:00:00.000Z"),
    })?.text,
    "Fewer than 1,000 requests in the last 30 days.",
  );
  const usage = summary(daily);
  assert.deepEqual(limitRefusals(usage, "claude"), {
    count: 27,
    days: 2,
    first: "2026-10-15",
    last: "2026-11-08",
  });
  assert.equal(limitRefusals(usage, "xai"), null);
  assert.match(
    verdict({ capacity: capacity([]), summary: usage })?.text ?? "",
    /From history: Claude hit a limit 27 times on 2 days \(15 Oct – 8 Nov\)\./u,
  );
});

test("a missing 5-hour share says no reading when the plan has that limit, and old shares count until their reset", () => {
  const weeklyOnly = (id: string) => ({
    ...seat(id, "claude", 0.5),
    windows: seat(id, "claude", 0.5).windows.filter((window) => window.windowSeconds === 604_800),
  });
  const [none] = enoughRows(view([weeklyOnly("a")]), capacity([]), undefined, now);
  assert.equal(none?.fiveHour, null);
  assert.equal(none?.fiveHourExpected, false);
  const unread = seat("b", "claude", 0.5);
  const listed = {
    ...unread,
    windows: unread.windows.map((window) =>
      window.windowSeconds === 18_000 ? { ...window, remainingRatio: null } : window,
    ),
  };
  const [expected] = enoughRows(view([listed]), capacity([]), undefined, now);
  assert.equal(expected?.fiveHour, null);
  assert.equal(expected?.fiveHourExpected, true);
  const stale = seat("c", "claude", 0.5, {
    windows: seat("c", "claude", 0.5).windows.map((window) => ({
      ...window,
      observedAt: new Date(now - 2 * hour).toISOString(),
    })),
  });
  // Two hours old, both windows still before their reset: each keeps its last-read value.
  const [old] = enoughRows(view([stale]), capacity([]), undefined, now);
  assert.deepEqual([old?.weekly?.left, old?.fiveHour?.share], [0.5, 0.8]);
  assert.equal(readAgeText(old?.weekly?.readAt ?? null, now), "read 2h ago");
  // Past the 5-hour window's reset the share is unread, while the weekly one still counts.
  const [reset] = enoughRows(view([stale]), capacity([]), undefined, now + 2 * hour);
  assert.deepEqual([reset?.weekly?.left, reset?.fiveHour], [0.5, null]);
  // A 5-hour share over fewer accounts than serve says how many it covers.
  const [part] = enoughRows(view([seat("d", "claude", 0.5), listed]), capacity([]), undefined, now);
  assert.deepEqual([part?.fiveHour?.of, part?.serving], [1, 2]);
});

// Seats read `ageMs` ago, with Home's own freshness for that age.
const read = (id: string, weekly: number, ageMs: number, resetAt?: number) =>
  seat(id, "claude", weekly, {
    observedAt: new Date(now - ageMs).toISOString(),
    freshness: ageMs >= quotaCollectInterval ? "stale" : "fresh",
    windows: seat(id, "claude", weekly).windows.map((window) => ({
      ...window,
      observedAt: new Date(now - ageMs).toISOString(),
      ...(resetAt !== undefined && window.windowSeconds === 604_800
        ? { resetAt: new Date(resetAt).toISOString() }
        : {}),
    })),
  });
const learning = capacity([forecast({ history: weeks(1) })]);
const verdictOf = (accounts: readonly Member[], at = now) => {
  const [row] = enoughRows(view(accounts), learning, undefined, at);
  return [row?.verdict?.chip, row?.verdict?.title, row?.unread];
};

// The collector re-reads an idle account only once its reading is due, so an idle reading is
// past any age cut-off for minutes in every cycle. Two loads a minute apart give one verdict.
test("a reading counts at its last-read value until its own reset, so aging never moves the verdict", () => {
  // Production: both seats used up and a learning forecast; one reading passes 30 minutes.
  const usedUp = ["Tight", "Weekly limit used up.", 0];
  assert.deepEqual(verdictOf([read("a", 0, 29 * minute), read("b", 0, 5 * minute)]), usedUp);
  assert.deepEqual(verdictOf([read("a", 0, 31 * minute), read("b", 0, 5 * minute)]), usedUp);
  assert.deepEqual(verdictOf([read("a", 0, 3 * hour), read("b", 0, 3 * hour)]), usedUp);
  // An account with weekly left that ages never turns the others' zero into "used up".
  const left = verdictOf([read("a", 0, 5 * minute), read("b", 0.4, 29 * minute)]);
  assert.notEqual(left[0], "Tight");
  assert.deepEqual(verdictOf([read("a", 0, 5 * minute), read("b", 0.4, 31 * minute)]), left);
});

test("a reading whose own reset passed is unread until read again, which is a real change", () => {
  const before = [read("a", 0, 3 * hour, now + minute), read("b", 0, 5 * minute)];
  assert.deepEqual(verdictOf(before), ["Tight", "Weekly limit used up.", 0]);
  // A minute later the week has reset for "a": not used up, and not yet read again.
  const [after] = enoughRows(view(before), learning, undefined, now + 2 * minute);
  assert.deepEqual([after?.verdict?.chip, after?.unread], ["Learning", 1]);
  assert.equal(uncountedText(after!), "1 has no weekly reading");
  // Without a reset time a reading is held at most its window's own length.
  const unknown = (ageMs: number) =>
    read("c", 0.5, ageMs).windows.map((window) => ({ ...window, resetAt: null }));
  const held = (ageMs: number) =>
    enoughRows(
      view([{ ...read("c", 0.5, ageMs), windows: unknown(ageMs) }]),
      learning,
      undefined,
      now,
    )[0];
  assert.equal(held(6 * 24 * hour)?.weekly?.left, 0.5);
  assert.equal(held(7 * 24 * hour)?.weekly, null);
});

test("a reading's age shows only once the collector is late, from the collector's own cadence", () => {
  assert.equal(readAgeText(null, now), null);
  assert.equal(readAgeText(now - readingOverdueMs + 1, now), null);
  assert.equal(readAgeText(now - readingOverdueMs, now), `read ${readingOverdueMs / minute}m ago`);
  // The row's age is its oldest counted reading's.
  const [row] = enoughRows(
    view([read("a", 0.2, 3 * hour), read("b", 0.4, 5 * minute)]),
    learning,
    undefined,
    now,
  );
  assert.equal(readAgeText(row?.weekly?.readAt ?? null, now), "read 3h ago");
});

// A source read that threw twice withholds the account for this load, though it may well have room:
// the lab's answer isn't known, and says why. A refusal stays as before.
test("an account whose read failed twice makes the lab's answer not known for this load", () => {
  const withheld = (id: string, failed: boolean): Member => ({
    ...seat(id, "claude", null),
    plan: null,
    windows: [],
    freshness: "never",
    nativeAccountId: null,
    ...(failed ? { viewUnavailable: true as const } : {}),
  });
  const used = [seat("a", "claude", 0), seat("b", "claude", 0)];
  const [failed] = enoughRows(view([...used, withheld("c", true)]), learning, undefined, now);
  assert.deepEqual(
    [failed?.verdict?.chip, failed?.verdict?.text],
    [
      "Unavailable",
      "1 account couldn't be read on the last check, so Claude's answer isn't known.",
    ],
  );
  assert.equal(uncountedText(failed!), "1 couldn't be read");
  // A lab whose only reading account failed has no weekly figure, and still says why.
  const [alone] = enoughRows(view([withheld("c", true)]), learning, undefined, now);
  assert.deepEqual([alone?.weekly, missingWeeklyText(alone!)], [null, "1 couldn't be read"]);
  const [refused] = enoughRows(view([...used, withheld("c", false)]), learning, undefined, now);
  assert.equal(refused?.verdict?.chip, "Learning");
  assert.equal(uncountedText(refused!), "1 not shown to you");
});

// A verdict is shown when it would be the same whatever the unread account holds. Only "every
// serving account read 0 left" rests on the figures this page reads; the pool's forecast doesn't.
test("a verdict the failed read can't change is shown, with the failure beside it", () => {
  const withheld = (id: string, failedRead: boolean): Member => ({
    ...seat(id, "claude", null),
    plan: null,
    windows: [],
    freshness: "never",
    nativeAccountId: null,
    ...(failedRead ? { viewUnavailable: true as const } : {}),
  });
  const failed = (id: string) => withheld(id, true);
  const note = "1 account couldn't be read on the last check.";
  // Another serving account has room, so the lab can't be "used up" whatever the failed one holds.
  const [room] = enoughRows(
    view([seat("a", "claude", 0), seat("b", "claude", 0.5), failed("c")]),
    learning,
    undefined,
    now,
  );
  assert.equal(room?.verdict?.chip, "Learning");
  assert.ok(room?.verdict?.text.endsWith(note), room?.verdict?.text);
  // The forecast's run-out stays, but not the lab's share, which would rest on the failed account.
  const runOut = capacity([
    forecast({ status: "estimated", runsOutAt: Date.parse("2026-11-27T17:00:00Z") }),
  ]);
  const [tight] = enoughRows(view([seat("a", "claude", 0.5), failed("c")]), runOut, undefined, now);
  assert.deepEqual(
    [tight?.verdict?.chip, tight?.verdict?.title, tight?.verdict?.text],
    ["Tight", null, `Projected to run out ~Fri 18:00. ${note}`],
  );
  // A refused account is never read, so the lab can't be "used up" either: the forecast stands.
  const [mixed] = enoughRows(
    view([seat("a", "claude", 0), withheld("d", false), failed("c")]),
    runOut,
    undefined,
    now,
  );
  assert.deepEqual(
    [mixed?.verdict?.chip, mixed?.verdict?.text],
    ["Tight", `Projected to run out ~Fri 18:00. ${note}`],
  );
});

// The edge: every other serving account read 0 left and one is unread, so that one decides between
// "Weekly limit used up" and the forecast's answer.
test("with every other serving account at 0 left, one failed read leaves the answer not known", () => {
  const failed: Member = {
    ...seat("c", "claude", null),
    plan: null,
    windows: [],
    freshness: "never",
    nativeAccountId: null,
    viewUnavailable: true,
  };
  const [row] = enoughRows(
    view([seat("a", "claude", 0), seat("b", "claude", 0), failed]),
    learning,
    undefined,
    now,
  );
  assert.deepEqual(
    [row?.verdict?.chip, row?.verdict?.title, row?.verdict?.text],
    [
      "Unavailable",
      null,
      "1 account couldn't be read on the last check, so Claude's answer isn't known.",
    ],
  );
  // "Covered" too would be "Weekly limit used up" with the failed account at 0.
  const covered = capacity([
    forecast({
      status: "estimated",
      points: [{ at: now + 71 * hour, median: 1, low: 1, high: 1, busy: 1 }],
    }),
  ]);
  const [cover] = enoughRows(
    view([seat("a", "claude", 0), seat("b", "claude", 0), failed]),
    covered,
    undefined,
    now,
  );
  assert.equal(cover?.verdict?.chip, "Unavailable");
});

// A run-out the pool's forecast projects is Tight whatever the failed account holds, so it stays,
// with the failure beside it: the lab's own figures would only add "Weekly limit used up".
test("a projected run-out stays Tight beside a failed read, even with every other seat at 0", () => {
  const failed = (id: string): Member => ({
    ...seat(id, "claude", null),
    plan: null,
    windows: [],
    freshness: "never",
    nativeAccountId: null,
    viewUnavailable: true,
  });
  const runsOutAt = Date.parse("2026-11-27T17:00:00Z");
  const of = (accounts: readonly Member[], windowSeconds: number) =>
    enoughRows(
      view(accounts),
      capacity([forecast({ status: "estimated", windowSeconds, runsOutAt })]),
      undefined,
      now,
    )[0]?.verdict;
  const used = [seat("a", "claude", 0), seat("b", "claude", 0)];
  assert.deepEqual(
    [of([...used, failed("c")], 604_800)?.chip, of([...used, failed("c")], 604_800)?.title],
    ["Tight", null],
  );
  assert.equal(
    of([...used, failed("c")], 604_800)?.text,
    "Projected to run out ~Fri 18:00. 1 account couldn't be read on the last check.",
  );
  assert.equal(
    of([...used, failed("c")], 18_000)?.text,
    "The 5-hour limit is projected to run out ~Fri 18:00. 1 account couldn't be read on the last check.",
  );
  // An identity failure leaves no account read at all; the pool's run-out still stands.
  assert.equal(
    of([failed("c"), failed("d")], 604_800)?.text,
    "Projected to run out ~Fri 18:00. 2 accounts couldn't be read on the last check.",
  );
});

// An account this viewer may not read has no state shown: it counts as neither serving nor not, the
// page says so, and "every serving account read 0 left" isn't claimed while it's there.
test("an account not shown to the viewer counts on neither side of serving", () => {
  const hidden: Member = {
    ...seat("b", "claude", null),
    state: "withheld",
    plan: null,
    windows: [],
    freshness: "never",
    nativeAccountId: null,
  };
  const paused: Member = { ...seat("c", "claude", 0.4), state: "disabled" };
  const [row] = enoughRows(
    view([seat("a", "claude", 0), hidden, paused]),
    learning,
    undefined,
    now,
  );
  assert.deepEqual([row?.notServing, row?.notShown, row?.unread, row?.serving], [1, 1, 0, 1]);
  assert.equal(uncountedText(row!), "1 of 2 isn't serving · 1 not shown to you");
  assert.equal(row && weeklyText(row).label, "serving account's weekly left");
  // The one serving account shown is at 0, but the one not shown might have room.
  assert.equal(row?.verdict?.chip, "Learning");
  const [alone] = enoughRows(view([hidden]), learning, undefined, now);
  assert.deepEqual([alone?.notServing, missingWeeklyText(alone!)], [0, "1 not shown to you"]);
  // An account not shown alone makes the weekly figure partial.
  const [partial] = enoughRows(view([seat("a", "claude", 0.5), hidden]), learning, undefined, now);
  assert.equal(partial && weeklyText(partial).label, "serving account's weekly left");
  // Beside a failed read, an account not shown keeps the answer from being "not known": with it
  // never read, "used up" can't be the answer whatever the failed one holds.
  const failed: Member = { ...hidden, id: "c", state: "withheld", viewUnavailable: true };
  const [both] = enoughRows(
    view([seat("a", "claude", 0), hidden, failed]),
    learning,
    undefined,
    now,
  );
  assert.deepEqual(
    [
      both?.verdict?.chip,
      both?.verdict?.text.endsWith("1 account couldn't be read on the last check."),
    ],
    ["Learning", true],
  );
});
