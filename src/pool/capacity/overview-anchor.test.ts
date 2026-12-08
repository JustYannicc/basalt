import assert from "node:assert/strict";
import { test } from "node:test";
import { capacityOverview } from "./overview.ts";
import type { CapacityHistory } from "./history.ts";
import type { CapacityReading } from "./normalize.ts";

// A lab's accounts are read at different instants, and the forecast pools them. These run the real
// overview over a stub history whose stored demand is flat and explicit, so every balance's own
// run-out (read at + balance / its share of the rate) can be worked out by hand.

const minute = 60_000;
const hour = 60 * minute;
const week = 7 * 24 * hour;
const monday = Date.UTC(2026, 10, 2);
const unit = { id: "u", label: "u" };
const cohort = JSON.stringify(["claude", 604_800, null, "u"]);
// Accounts' worth per hour, for the whole lab. Two accounts with equal traffic take half each.
const perHour = 0.01;
const now = monday + 3 * week + 10 * hour + 20 * minute;
const far = now + 6 * 24 * hour;

const reading = (account: string, observedAt: number, remaining: number): CapacityReading => ({
  account,
  provider: "claude",
  plan: "Max",
  windowSeconds: 604_800,
  mode: null,
  observedAt,
  resetAt: far,
  staleAt: observedAt + 40 * minute,
  observationSource: "fixture",
  full: 1,
  remaining,
  unit,
  source: "reference-plan",
  knownWeight: true,
  revision: "r1",
});

function history(latest: readonly CapacityReading[]): CapacityHistory {
  const points = [];
  for (let at = monday; at < Math.floor(now / hour) * hour; at += hour)
    points.push({
      provider: "claude",
      windowSeconds: 604_800,
      mode: null,
      unit,
      hour: at,
      demand: perHour,
      coverage: 1,
      censored: false,
      membershipIncomplete: false,
      sourceAt: { from: at, to: at + hour },
    });
  const data = {
    trackingSince: monday,
    cohortTrackingSince: {},
    readAt: Math.max(...latest.map((entry) => entry.observedAt)),
    completedWeeks: 3,
    points,
    latestReadings: latest,
    accountStates: latest.map((entry) => ({
      account: entry.account,
      provider: "claude",
      windowSeconds: 604_800,
      usable: true,
      bankedAvailable: 0,
    })),
    unclassifiedProviders: [],
    accountDemandTotals: {
      [cohort]: Object.fromEntries(latest.map((entry) => [entry.account, 1])),
    },
    rollingUse: {},
    rollingComplete: {},
    refills: [],
  };
  return {
    read: async () => [{ provider: "claude", windowSeconds: 604_800, mode: null, unit, at: now }],
    demandData: async () => data,
  } as unknown as CapacityHistory;
}

const weekly = async (latest: readonly CapacityReading[], at = now) =>
  (await capacityOverview(history(latest), "pool", at - week, at)).forecasts.find(
    (entry) => entry.windowSeconds === 604_800,
  )!;

test("an older balance is taken down by its own share of the rate to the newest reading", async () => {
  // a's reads failed three days ago; b is current. a's own reading says it has 0.5 - 72 h x 0.005.
  const stale = await weekly([
    reading("a", now - 72 * hour, 0.5),
    reading("b", now - 2 * minute, 0.3),
  ]);
  const own = await weekly([
    reading("a", now - 2 * minute, 0.5 - 72 * 0.005),
    reading("b", now - 2 * minute, 0.3),
  ]);
  assert.equal(stale.status, "estimated");
  assert.ok(stale.runsOutAt !== null, "a's own reading and the rate leave the lab short: Tight");
  assert.equal(stale.runsOutAt, own.runsOutAt);
  // Never less cautious than the stale balance taken as current, which projected no run-out.
  const current = await weekly([
    reading("a", now - 2 * minute, 0.5),
    reading("b", now - 2 * minute, 0.3),
  ]);
  assert.ok(current.runsOutAt === null || current.runsOutAt >= stale.runsOutAt);
  // An account whose own reading and the rate say it ran out lends nothing: the lab runs out when
  // b alone does, as if a were read empty.
  const empty = await weekly([
    reading("a", now - 200 * hour, 0.5),
    reading("b", now - 2 * minute, 0.3),
  ]);
  const readEmpty = await weekly([
    reading("a", now - 2 * minute, 0),
    reading("b", now - 2 * minute, 0.3),
  ]);
  assert.equal(empty.runsOutAt, readEmpty.runsOutAt);
  // Time passing with nothing new read never moves it.
  const later = await weekly(
    [reading("a", now - 72 * hour, 0.5), reading("b", now - 2 * minute, 0.3)],
    now + 50 * minute,
  );
  assert.equal(later.runsOutAt, stale.runsOutAt);
});

test("a lab read long ago still finds the run-out its last reading expected, even when it is past", async () => {
  // One account, 0.9 left, the whole 0.01 an hour: its own run-out is 90 hours after its reading.
  for (const age of [48 * hour, 96 * hour]) {
    const read = now - age;
    const forecast = await weekly([reading("a", read, 0.9)]);
    assert.equal(forecast.status, "estimated");
    assert.ok(forecast.runsOutAt !== null, `read ${age / hour} h ago, it still runs out`);
    assert.ok(Math.abs(forecast.runsOutAt - (read + 90 * hour)) <= 2 * hour);
    // The projection still reaches three days past now, so no run-out hides past its end.
    assert.ok(forecast.points.at(-1)!.at >= now + 71 * hour);
  }
});

test("a rolling 5-hour reading counts only once its chain has reached that exact reading", async () => {
  const group = JSON.stringify(["claude", 18_000, "rolling", "u"]);
  const short = (observedAt: number): CapacityReading => ({
    ...reading("a", observedAt, 60),
    windowSeconds: 18_000,
    mode: "rolling",
    resetAt: null,
    full: 100,
  });
  const reasons = async (chainAt: number) => {
    const base = history([reading("a", now - 2 * minute, 0.5)]);
    const data = await base.demandData("pool");
    const read = now - 2 * minute;
    const points: (typeof data.points)[number][] = [];
    for (let at = monday; at < Math.floor(now / hour) * hour; at += hour)
      points.push({
        ...data.points[0]!,
        windowSeconds: 18_000,
        mode: "rolling",
        hour: at,
        demand: 1,
      });
    const stub = {
      read: async () => [
        { provider: "claude", windowSeconds: 18_000, mode: "rolling", unit, at: now },
      ],
      demandData: async () => ({
        ...data,
        points: [...data.points, ...points],
        latestReadings: [...data.latestReadings, short(read)],
        accountStates: [
          ...data.accountStates,
          {
            account: "a",
            provider: "claude",
            windowSeconds: 18_000,
            usable: true,
            bankedAvailable: 0,
          },
        ],
        accountDemandTotals: { ...data.accountDemandTotals, [group]: { a: 1 } },
        rollingUse: { [group]: { a: [] } },
        rollingComplete: { [group]: { a: { at: chainAt, complete: true } } },
      }),
    } as unknown as CapacityHistory;
    const answer = await capacityOverview(stub, "pool", now - week, now);
    return answer.forecasts.find((entry) => entry.windowSeconds === 18_000)!.reasons;
  };
  const rolling = (list: readonly string[]) =>
    list.some((reason) => reason.startsWith("The rolling five-hour expiry"));
  assert.equal(rolling(await reasons(now - 2 * minute)), false);
  // After a sampler gap the chain stopped before this reading, so its use since is unknown.
  assert.equal(rolling(await reasons(now - 25 * minute)), true);
});

test("shortfall and sizing count only the hours still ahead, however old the reading", async () => {
  // Read 96 and 110 hours ago, both have run out by their own readings. What is short from now on
  // is the same, so the shortfall, its stretches and the advice must be the same.
  const at = async (age: number) => weekly([reading("a", now - age, 0.9)]);
  const [older, oldest] = [await at(96 * hour), await at(110 * hour)];
  const ahead = Math.ceil(now / hour) * hour;
  for (const forecast of [older, oldest])
    for (const stretch of [
      ...(forecast.ordinary?.stretches ?? []),
      ...(forecast.busy?.stretches ?? []),
    ])
      assert.ok(stretch.from >= ahead, "no shortfall stretch starts before now");
  assert.ok((older.ordinary?.amount ?? 0) > 0);
  assert.equal(older.ordinary?.amount, oldest.ordinary?.amount);
  assert.equal(older.busy?.amount, oldest.busy?.amount);
  assert.equal(older.ordinary?.accounts, oldest.ordinary?.accounts);
});

test("a sample stamped after the asked end is still the latest reading, never a missing one", async () => {
  // The page's clock and the sample's stamp come from different machines. A page 2 seconds behind
  // asks for an end just before the newest sample; that sample must still be read.
  const read = now - 2 * minute;
  const latest = [reading("a", read, 0.5), reading("b", read, 0.3)];
  const answer = await capacityOverview(history(latest), "pool", read - 2_000 - week, read - 2_000);
  const forecast = answer.forecasts.find((entry) => entry.windowSeconds === 604_800);
  assert.equal(forecast?.status, "estimated");
  assert.equal(answer.to, read);
  assert.equal(answer.readAt, read);
});
