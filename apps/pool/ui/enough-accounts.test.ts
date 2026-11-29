import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decodeSelectedAccountView, type SelectedAccountView } from "apps";
import type { CapacityForecast, PoolCapacityHistory } from "../capacity-contract.ts";
import type { Account, PoolView } from "../contract.ts";
import type { UsageForecast } from "../usage-forecast-contract.ts";
import type { PoolUsageSummaryResult, UsageSummaryGroup } from "../usage-overview-contract.ts";
import { enoughRows, uncountedText, weeklyText } from "./enough-accounts.ts";
import { labVerdict, limitRefusals, waitingFor, waitReasons } from "./enough-verdict.ts";
import { healthText, isServing, labHealth } from "./lab-health.ts";
import { accountsInPoolText, labAccounts } from "./overview-accounts.ts";
import { defaultRange } from "./summary-model.ts";

const now = Date.parse("2026-11-26T10:00:00Z");
const hour = 3_600_000;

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
  assert.equal(uncountedText(partial), "1 of 3 isn't serving · 1 has no current weekly reading");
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
        reasons: ["A current account balance is missing or older than 15 minutes."],
        history: weeks(3),
      }),
    ]),
    "Waiting for a current reading from every account; 3 full weeks of readings so far.",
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
        reasons: ["A current account balance is missing or older than 15 minutes."],
      }),
    ]),
  });
  assert.deepEqual(
    [missing?.chip, missing?.text],
    [
      "Unavailable",
      "Waiting for a current reading from every account; 3 full weeks of readings so far.",
    ],
  );
  const out = verdict({
    weekly: { ...weekly, left: 0, share: 0, resetAt: "2026-11-30T08:00:00Z" },
    capacity: capacity([]),
  });
  assert.deepEqual(
    [out?.chip, out?.title, out?.text],
    ["Tight", "Weekly limit used up.", "Back Mon 09:00."],
  );
  // Used up is decided from the accounts that were read; the unread ones show as missing beside it.
  const unread = verdict({
    weekly: { ...weekly, left: 0, share: 0, unread: 2 },
    capacity: capacity([]),
  });
  assert.deepEqual(
    [unread?.chip, unread?.title],
    ["Tight", "Weekly limit used up on every account with a current reading."],
  );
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

test("a weekly reading that ages out between two loads never changes the verdict", () => {
  // Production on 29-11: two serving Claude seats, both used up, while the capacity forecast is
  // still learning. On one load a seat's weekly reading was past its 30 minutes and dropped out.
  const learning = capacity([forecast({ status: "learning", history: weeks(1) })]);
  const aged = (member: Member): Member => ({
    ...member,
    windows: member.windows.map((window) =>
      window.windowSeconds === 604_800
        ? { ...window, observedAt: new Date(now - 31 * 60_000).toISOString() }
        : window,
    ),
  });
  const load = (agedOut: boolean) =>
    enoughRows(
      view([
        seat("a", "claude", 0),
        agedOut ? aged(seat("b", "claude", 0)) : seat("b", "claude", 0),
      ]),
      learning,
      summary([]),
      now,
    )[0]!;
  const both = load(false);
  const one = load(true);
  assert.deepEqual([both.verdict?.chip, both.verdict?.title], ["Tight", "Weekly limit used up."]);
  // Same class on both loads; the missing reading shows as missing, not as a different answer.
  assert.equal(one.verdict?.chip, both.verdict?.chip);
  assert.equal(one.verdict?.title, "Weekly limit used up on every account with a current reading.");
  assert.deepEqual([one.weekly?.of, uncountedText(one)], [1, "1 has no current weekly reading"]);
  // The same inputs always give the same verdict.
  assert.deepEqual(load(true).verdict, one.verdict);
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

test("a missing 5-hour share says no reading when the plan has that limit, and stale shares never count", () => {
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
  const [old] = enoughRows(view([stale]), capacity([]), undefined, now);
  assert.equal(old?.weekly, null);
  assert.equal(old?.fiveHour, null);
  // A 5-hour share over fewer accounts than serve says how many it covers.
  const [part] = enoughRows(view([seat("d", "claude", 0.5), listed]), capacity([]), undefined, now);
  assert.deepEqual([part?.fiveHour?.of, part?.serving], [1, 2]);
});
