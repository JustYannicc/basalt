import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CellPace,
  averageHalfLifeMs,
  cellDispatchTargetMs,
  cellMinuteMs,
  slowStartCalls,
  slowStartDoublingMs,
} from "./runtime-fleet/cell-pace.ts";
import type { FleetRow } from "./runtime-fleet/state.ts";
import { slotKey } from "./runtime-slots/activity.ts";
import type { HomeDispatchStage } from "../telemetry/pool-request.ts";
import { slotIdentity } from "../../scripts/pool-tests/runtime-slots-fixture.ts";

const readyAt = 1_000;
const row = (active: number, slotId = "slot-1", phase: FleetRow["phase"] = "ready"): FleetRow => ({
  target: slotIdentity(slotId),
  phase,
  phaseAt: readyAt,
  active,
  lastUsedAt: readyAt,
});
/** A call whose credential Home chose and admitted in `homeMs`, as the node's timing reports it. */
const answered = (homeMs: number, requestMs = homeMs + 40): HomeDispatchStage[] => [
  { stage: "authenticate", duration_ms: 1, outcome: "ok" },
  { stage: "selection", duration_ms: Math.floor(homeMs / 2), outcome: "ok" },
  { stage: "admission", duration_ms: homeMs - Math.floor(homeMs / 2), outcome: "ok" },
  { stage: "reply_write", duration_ms: 1, outcome: "ok" },
  { stage: "ping", duration_ms: 2, outcome: "ok" },
  { stage: "rpop", duration_ms: requestMs, outcome: "ok" },
];
/** A request whose reply, and with it Home's own stages, never reached the node. */
const unanswered = (requestMs: number, outcome = "timeout"): HomeDispatchStage[] => [
  { stage: "ping", duration_ms: 2, outcome: "ok" },
  { stage: "rpop", duration_ms: requestMs, outcome },
];
const fixture = (start = readyAt) => {
  let now = start;
  const lines: string[] = [];
  const pace = new CellPace(
    () => now,
    (line) => lines.push(line),
  );
  return {
    pace,
    lines,
    at: (value: number) => {
      now = value;
    },
    records: () =>
      lines.map((line) => {
        assert.match(line, /^POOL_FLEET_CELL_MINUTE \{/);
        return JSON.parse(line.slice("POOL_FLEET_CELL_MINUTE ".length)) as Record<string, unknown>;
      }),
  };
};
const settled = readyAt + 10 * 60_000;

test("a just-ready cell starts at three calls and doubles every ten seconds until it has no limit", () => {
  const f = fixture();
  const expected = [3, 6, 12, 24, 48, 96];
  for (const [step, limit] of expected.entries()) {
    f.at(readyAt + step * slowStartDoublingMs);
    assert.equal(f.pace.limit(row(0)), limit, `step ${step} starts`);
    f.at(readyAt + (step + 1) * slowStartDoublingMs - 1);
    assert.equal(f.pace.limit(row(0)), limit, `step ${step} holds until its end`);
  }
  assert.equal(slowStartCalls, 3);
  f.at(readyAt + expected.length * slowStartDoublingMs);
  assert.equal(f.pace.limit(row(0)), Number.MAX_SAFE_INTEGER);
  // A clock behind the row's phase counts as just ready, never as a later step.
  f.at(readyAt - 5_000);
  assert.equal(f.pace.limit(row(0)), 3);
});

test("a cell whose Home is slower than the target on average takes no call beyond what it holds, and grows back from that count once it is under", () => {
  const f = fixture(settled);
  assert.equal(f.pace.limit(row(5)), Number.MAX_SAFE_INTEGER);
  f.pace.observe("slot-1", answered(cellDispatchTargetMs + 900));
  assert.equal(f.pace.place(row(5)), 5, "a call placed over the target holds it at its five");
  assert.equal(f.pace.limit(row(3)), 5, "a held call that ends lets one new call in");
  assert.equal(f.pace.limit(row(7)), 5, "a count above the hold never raises it");
  assert.equal(f.pace.limitedBy(row(5)), "stop_rule");
  // One fast answer leaves the average over; the second brings it under, and the hold ends.
  f.pace.observe("slot-1", answered(20));
  assert.equal(f.pace.limitedBy(row(5)), "stop_rule");
  f.pace.observe("slot-1", answered(20));
  assert.equal(f.pace.limitedBy(row(5)), "slow_start", "it starts again from the five it held");
  assert.equal(f.pace.limit(row(5)), 5);
  f.at(settled + slowStartDoublingMs);
  assert.equal(f.pace.limit(row(5)), 10);
  f.at(settled + 6 * slowStartDoublingMs);
  assert.equal(f.pace.limit(row(5)), Number.MAX_SAFE_INTEGER);
});

test("a request Home never answered holds the cell at one call, and it grows back from one", () => {
  const f = fixture(settled);
  f.pace.observe("slot-1", answered(20));
  f.pace.place(row(6));
  f.pace.observe("slot-1", unanswered(10_000));
  assert.equal(f.pace.limit(row(6)), 1, "whatever it holds, one call at a time");
  assert.equal(f.pace.limitedBy(row(1)), "stop_rule");
  let fast = 0;
  while (f.pace.limitedBy(row(1)) === "stop_rule") {
    f.pace.observe("slot-1", answered(20));
    assert.ok(++fast < 10);
  }
  assert.equal(f.pace.limit(row(0)), 1);
  f.at(settled + slowStartDoublingMs);
  assert.equal(f.pace.limit(row(0)), 2);
  f.at(settled + 2 * slowStartDoublingMs);
  assert.equal(f.pace.limit(row(0)), 4);
});

test("an average fades without new answers, so a hold can't outlast what its Home last said", () => {
  const f = fixture(settled);
  f.pace.observe("slot-1", answered(100, 2 * cellDispatchTargetMs));
  assert.equal(f.pace.place(row(1)), 1);
  f.at(settled + averageHalfLifeMs - 1);
  assert.equal(f.pace.limitedBy(row(1)), "stop_rule");
  f.at(settled + averageHalfLifeMs + 1);
  assert.equal(f.pace.limitedBy(row(1)), "slow_start", "it grows back from its one call");
  assert.equal(f.pace.limit(row(1)), 1);
});

test("the node's whole wait decides: a slow wait with little of it in Home holds the cell, and timing without a credential request holds nothing", () => {
  const f = fixture(settled);
  f.pace.observe("slot-1", [{ stage: "authenticate", duration_ms: 9_000, outcome: "ok" }]);
  f.pace.observe("slot-1", []);
  f.pace.observe("slot-1", unanswered(300, "error"));
  assert.equal(f.pace.limit(row(4)), Number.MAX_SAFE_INTEGER);
  f.pace.observe("slot-3", answered(50, 2_500));
  assert.equal(f.pace.limit(row(4, "slot-3")), 4, "2.5 s waited, 50 ms of it in Home: held");
  // Home's own time counts too, when it is the longer of the two.
  f.pace.observe("slot-4", [
    { stage: "selection", duration_ms: 1_400, outcome: "ok" },
    { stage: "admission", duration_ms: 600, outcome: "ok" },
    { stage: "rpop", duration_ms: 300, outcome: "ok" },
  ]);
  assert.equal(f.pace.limit(row(4, "slot-4")), 4);
  f.pace.observe("slot-2", answered(9_000));
  assert.equal(f.pace.limit(row(4)), Number.MAX_SAFE_INTEGER, "another cell's Home is its own");
  assert.equal(f.pace.limit(row(4, "slot-2")), 4);
});

test("a cell over the target with no call held may still take one, so its average can recover", () => {
  const f = fixture(settled);
  f.pace.observe("slot-1", answered(5_000));
  assert.equal(f.pace.limit(row(0)), 1);
});

test("only a placed call fixes a hold: reading a limit from an older count never does", () => {
  const f = fixture(settled);
  f.pace.observe("slot-1", answered(5_000));
  assert.equal(f.pace.limit(row(7)), 7);
  assert.equal(f.pace.limit(row(2)), 2, "nothing was fixed by the reads");
  assert.equal(f.pace.place(row(2)), 2);
  assert.equal(f.pace.limit(row(7)), 2);
});

test("the hold never raises a just-ready cell's allowance", () => {
  const f = fixture();
  f.pace.observe("slot-1", answered(5_000));
  assert.equal(f.pace.place(row(2)), 2);
  f.at(readyAt + 2 * slowStartDoublingMs);
  assert.equal(f.pace.limit(row(9)), 2, "held at its count when it crossed");
});

test("a cell holding a call writes one line a minute, numbers only, with its key's first characters", async () => {
  const f = fixture(settled);
  await f.pace.minute(row(0));
  assert.equal(f.lines.length, 0, "an idle cell with no call writes nothing");
  await f.pace.minute(row(2));
  assert.equal(f.lines.length, 0, "the first sighting opens the minute");
  f.at(settled + cellMinuteMs - 1);
  await f.pace.minute(row(2));
  assert.equal(f.lines.length, 0, "not before the minute is full");
  f.at(settled + cellMinuteMs);
  f.pace.observe("slot-1", answered(400, 450));
  f.pace.observe("slot-1", unanswered(950));
  f.pace.observe("slot-1", unanswered(300, "error"));
  f.pace.signals("slot-1", { ready: { lapses: 4, flips: 1 } });
  await f.pace.minute(row(2));
  const key = (await slotKey("slot-1")).slice(0, 8);
  assert.deepEqual(f.records(), [
    {
      cell: key,
      active: 2,
      // The unanswered request held it at one call; under the target, it grows back from one.
      limit: 1,
      heldBy: null,
      turnedAway: 0,
      averageMs: 510,
      waitMeanMs: 567,
      waitMaxMs: 950,
      homeMeanMs: 400,
      homeMaxMs: 400,
      requests: 3,
      timeouts: 1,
      errors: 1,
      flips: 1,
      lapses: 4,
      stalls: null,
    },
  ]);
  assert.match(key, /^[0-9a-f]{8}$/);
  assert.doesNotMatch(f.lines[0]!, /slot-1/);
  // The next minute counts afresh, and a call that found this cell held says so.
  f.at(settled + 2 * cellMinuteMs);
  f.pace.observe("slot-1", answered(4_000, 4_100));
  f.pace.turnedAway([row(2)]);
  await f.pace.minute(row(2));
  const [, second] = f.records();
  assert.equal(second?.requests, 1);
  assert.equal(second?.homeMaxMs, 4_000);
  assert.equal(second?.waitMaxMs, 4_100);
  assert.equal(second?.timeouts, 0);
  assert.equal(second?.heldBy, "stop_rule");
  assert.equal(second?.turnedAway, 1);
  assert.equal(second?.limit, 2);
});

test("an idle cell's next line covers a whole minute from its next call, not the quiet gap", async () => {
  const f = fixture(settled);
  await f.pace.minute(row(2));
  f.at(settled + 30_000);
  await f.pace.minute(row(0));
  f.at(settled + 70_000);
  await f.pace.minute(row(1));
  assert.equal(f.lines.length, 0, "its minute opened again at its next call");
  f.at(settled + 70_000 + cellMinuteMs);
  await f.pace.minute(row(1));
  assert.equal(f.lines.length, 1);
});

test("a cell's line says which rule held it when calls found no cell, the stop rule over its slow start", async () => {
  const lineOf = async (calls: (f: ReturnType<typeof fixture>) => void, start = readyAt) => {
    const f = fixture(start);
    await f.pace.minute(row(3));
    calls(f);
    f.at(start + cellMinuteMs);
    await f.pace.minute(row(3));
    const [line] = f.records();
    return { heldBy: line?.heldBy, turnedAway: line?.turnedAway };
  };
  // A just-ready cell at its three calls counts the calls that found no cell; one under it doesn't.
  assert.deepEqual(await lineOf((f) => f.pace.turnedAway([row(3), row(3), row(2)])), {
    heldBy: "slow_start",
    turnedAway: 2,
  });
  assert.deepEqual(
    await lineOf((f) => {
      f.pace.observe("slot-1", answered(4_000));
      f.pace.turnedAway([row(3)]);
    }, settled),
    { heldBy: "stop_rule", turnedAway: 1 },
  );
  assert.deepEqual(
    await lineOf((f) => {
      f.pace.turnedAway([row(3)]);
      f.pace.observe("slot-1", answered(4_000));
      f.pace.turnedAway([row(3), row(3)]);
    }),
    { heldBy: "stop_rule", turnedAway: 3 },
  );
  // Placing a call or reading a limit turns nothing away: only a call that found no cell does.
  assert.deepEqual(
    await lineOf((f) => {
      f.pace.place(row(3));
      f.pace.limit(row(9));
      f.pace.limitedBy(row(3));
    }),
    { heldBy: null, turnedAway: 0 },
  );
});

test("a cell's line carries where its CPU went when its image reports it, and leaves it out otherwise", async () => {
  const f = fixture(settled);
  await f.pace.minute(row(1, "slot-1"));
  await f.pace.minute(row(1, "slot-2"));
  const cpu = { home_ms: 21_000, node_ms: 9_000, steal_ms: 300, window: 7 };
  f.pace.signals("slot-1", { cpu });
  f.at(settled + cellMinuteMs);
  await f.pace.minute(row(1, "slot-1"));
  await f.pace.minute(row(1, "slot-2"));
  const [withCpu, without] = f.records();
  assert.deepEqual(withCpu?.cpu, cpu);
  assert.equal(without && "cpu" in without, false);
  assert.equal(without?.requests, 0, "a cell holding a call writes its line with no request");
  assert.equal(without?.averageMs, null);
});

test("a cell that left the fleet is forgotten, and a draining cell holding calls still writes", async () => {
  const f = fixture(settled);
  f.pace.observe("slot-1", answered(5_000));
  f.pace.retain(new Set(["slot-2"]));
  assert.equal(f.pace.limit(row(4)), Number.MAX_SAFE_INTEGER);
  await f.pace.minute(row(3, "slot-2", "draining"));
  f.at(settled + cellMinuteMs);
  await f.pace.minute(row(3, "slot-2", "draining"));
  assert.equal(f.records()[0]?.active, 3);
  assert.equal(f.records()[0]?.limit, null);
});
