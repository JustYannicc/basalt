import { readFailure, readSuspect } from "./runtime-fleet/failure-record.ts";
import { upkeepCadenceMs } from "./runtime-fleet/phase-bounds.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { deferred, SlotMemory } from "../../scripts/pool-tests/runtime-slot-storage.ts";
import { SlotRefused, type SlotIdentity, type SlotTarget } from "./runtime-slots/contract.ts";
import type { NativeStreamLease } from "./native-streams.ts";
import { ControlFailure } from "./json.ts";
import { FleetRefused, RuntimeFleetState } from "./runtime-fleet/state.ts";
import { PoolStartupDeadline } from "./lifecycle.ts";
import {
  RuntimeFleet,
  fenceDecidedMs,
  rootWaitingMs,
  type FleetCell,
} from "./runtime-fleet/controller.ts";
import type { PrimaryRoute } from "./runtime-fleet/state.ts";
import { fleetRouting } from "./runtime-fleet/production.ts";
import { decodeResumeTarget } from "./stream-resume.ts";
import {
  rememberRuntimeFailure,
  retainRuntimeFailure,
  runtimeFailureHeaders,
} from "./runtime-route-diagnostic.ts";
import { forwardRecoverably, markRootFallbackCap } from "./runtime-fleet/retry.ts";
import { rootFallbackBurst, rootFallbackPerSecond } from "./runtime-fleet/root-fallback.ts";
import { RemoteRuntimeDefect, runtimeErrorResponse } from "./runtime-slots/request-error.ts";
import { ProviderObservationRefused } from "./runtime-provider/read.ts";
import { restartStartBoundMs } from "./runtime-slots/forced-restart-timing.ts";
import {
  cellDispatchTargetMs,
  cellMinuteMs,
  slowStartCalls,
  slowStartDoublingMs,
} from "./runtime-fleet/cell-pace.ts";
import { dispatchTimingHeader } from "./dispatch-timing.ts";
import { slotKey } from "./runtime-slots/activity.ts";

const responseModule = "./native-response.worker.ts";
const { nativeResponse } = (await import(responseModule)) as {
  nativeResponse(response: Response, lease: NativeStreamLease): Response;
};

/**
 * How long a cell's answer stays open with no test closing it. Each answer stays open as a held
 * stream does, and no test here keeps one open this long, so one still open is a test reading to its
 * end an answer it never meant a cell to give; the read then fails with that, not the runner's timeout.
 */
const openAnswerBoundMs = 10_000;
const openAnswer = (bodies: ReadableStreamDefaultController<Uint8Array>[], init?: ResponseInit) => {
  // Its timer never keeps the run alive, so an answer left open costs nothing past its test.
  const bound = AbortSignal.timeout(openAnswerBoundMs);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        bodies.push(controller);
        bound.addEventListener(
          "abort",
          () => {
            try {
              controller.error(
                new Error(
                  `a cell's answer was still open after ${openAnswerBoundMs} ms: a cell took a call this test reads to its end`,
                ),
              );
            } catch {
              // The test closed it already.
            }
          },
          { once: true },
        );
      },
    }),
    init,
  );
};

function fixture(
  maximum = 4,
  targetActive = 1,
  primary: {
    primary?: PrimaryRoute;
    primaryAvailable?(): boolean;
    primaryHoldMs?(): number;
    recoverPrimary?(): Promise<void>;
    enabled?(): boolean;
    recentDemandUntil?(): Promise<number>;
  } = {},
) {
  const state = new RuntimeFleetState(new SlotMemory(), maximum, () => 100);
  const pending: Promise<unknown>[] = [];
  const cells = new Map<string, FleetCell>();
  const selected = new Map<string, SlotIdentity>();
  const calls = { starts: 0, dispatches: 0, legacy: 0, installs: 0, retires: 0 };
  const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  let index = 0,
    pressure = 0,
    retirementLost = false,
    now = 200;
  const demandAlarms: number[] = [];
  const target = (): SlotIdentity => ({
    format: "pool-runtime-slot-v1",
    controllerId: "controller",
    slotId: `slot-${++index}`,
    applicationId: "blue",
    applicationVersion: "1",
    instanceId: `instance-${index}`,
    imageDigest: `sha256:${"a".repeat(64)}`,
    imageInput: "image",
    homePeerOrdinal: index,
    bootId: `boot-${index}`,
  });
  const cell = (value: SlotTarget) => {
    const existing = cells.get(value.slotId);
    if (existing) return existing;
    let retired = false;
    const next: FleetCell = {
      start: async () => {
        calls.starts++;
        const identity = { ...value, bootId: `boot-${value.homePeerOrdinal}` };
        selected.set(value.slotId, identity);
        return identity;
      },
      observe: async () => selected.get(value.slotId),
      selected: async () => selected.get(value.slotId),
      forward: async (_request, _port, _pool, beforeDispatch) => {
        beforeDispatch();
        calls.dispatches++;
        return openAnswer(bodies);
      },
      install: async () => {
        calls.installs++;
      },
      abortPool: () => {},
      drain: async () => ({ active: 0, known: true }),
      retire: async (_identity, begin) => {
        await begin();
        calls.retires++;
        retired = true;
        if (retirementLost) throw new Error("lost retirement acknowledgement");
        return true;
      },
      retired: async () => retired,
      failed: async () => false,
    };
    cells.set(value.slotId, next);
    return next;
  };
  const fleet = new RuntimeFleet({
    state,
    target: async () => target(),
    cell,
    legacyActive: async () => pressure,
    currentRequests: () => pressure,
    targetActive,
    maximum,
    idleMilliseconds: 50,
    defer: (work) => {
      pending.push(work);
    },
    wrap: nativeResponse,
    now: () => now,
    demandAt: (at) => {
      demandAlarms.push(at);
    },
    ...primary,
  });
  const add = async () => {
    const value = target();
    await state.reserve(value);
    await state.dispatch(value);
    selected.set(value.slotId, value);
    await state.ready(value);
    return value;
  };
  const legacy = async () => {
    calls.legacy++;
    return new Response("legacy");
  };
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  return {
    state,
    fleet,
    target,
    cell,
    add,
    calls,
    selected,
    bodies,
    legacy,
    settle,
    demandAlarms,
    advance: (at: number) => {
      now = at;
    },
    pressure: (value: number) => {
      pressure = value;
    },
    loseRetirement: () => {
      retirementLost = true;
    },
  };
}
/**
 * Every call a test starts through `request` ends with its test. A call still held when its test
 * failed would otherwise keep its recovery deadline, and the run, alive long after.
 */
let testCalls = new AbortController();
beforeEach(() => {
  testCalls = new AbortController();
});
afterEach(() => {
  testCalls.abort(new Error("the test that started this call has ended"));
});
const request = () =>
  new Request("https://synthetic.invalid/v1/responses", {
    method: "POST",
    signal: testCalls.signal,
  });
/** How many event-loop turns a test waits for calls to reach the root before it fails. */
const warmUpTurns = 10_000;
/** The fixture's ledger stamps every phase at 100. */
const readyAt = 100;
/** A cell whose answers say how long its Home took to choose and admit each call's credential. */
const timed = (f: ReturnType<typeof fixture>, identity: SlotIdentity) => {
  let homeMs = 0;
  f.cell(identity).forward = async (_request, _port, _pool, beforeDispatch) => {
    beforeDispatch();
    f.calls.dispatches++;
    return openAnswer(f.bodies, {
      headers: {
        [dispatchTimingHeader]: JSON.stringify([
          { stage: "selection", duration_ms: homeMs - 10, outcome: "ok" },
          { stage: "admission", duration_ms: 10, outcome: "ok" },
          { stage: "rpop", duration_ms: homeMs + 5, outcome: "ok" },
        ]),
      },
    });
  };
  return (ms: number) => {
    homeMs = ms;
  };
};
const call = (f: ReturnType<typeof fixture>) =>
  f.fleet.forward(request(), "pool", f.legacy, () => {});

test("a burst inside the growth throttle arms one demand deadline and expands without another request", async () => {
  const f = fixture(3, 2);
  await (await f.fleet.forward(request(), "pool", f.legacy, () => {})).text();
  await f.settle();
  assert.equal(f.calls.starts, 0);
  f.pressure(6);
  await Promise.all(
    [1, 2, 3].map(async () =>
      (await f.fleet.forward(request(), "pool", f.legacy, () => {})).text(),
    ),
  );
  await f.settle();
  assert.deepEqual(f.demandAlarms, [300]);
  assert.equal(f.calls.starts, 0);
  f.advance(300);
  await f.fleet.upkeep();
  await f.settle();
  assert.equal(f.calls.starts, 3);
});

test("demand starts several named runtimes while legacy keeps serving the triggering request", async () => {
  const f = fixture(3, 2);
  f.pressure(6);
  assert.equal(
    await (await f.fleet.forward(request(), "pool", f.legacy, () => {})).text(),
    "legacy",
  );
  await f.settle();
  assert.equal(f.calls.starts, 3);
  assert.equal(f.calls.legacy, 1);
  const responses = await Promise.all(
    [1, 2, 3].map(() => f.fleet.forward(request(), "pool", f.legacy, () => {})),
  );
  assert.deepEqual(
    (await f.state.inspect()).map((row) => row.active),
    [1, 1, 1],
  );
  await Promise.all(responses.map((response) => response.body!.cancel()));
  await f.settle();
});

test("growth asks for a cell for every started share of the target, since the root serves last", async () => {
  // Ready cells take every call and the root only what none can, so the cells alone cover the
  // demand: three calls at a target of two want two cells, where rounding down asked for one.
  for (const [pressure, cells] of [
    [2, 1],
    [3, 2],
    [5, 3],
  ] as const) {
    const f = fixture(4, 2, { ...fleetRouting, primaryAvailable: () => true });
    f.pressure(pressure);
    assert.equal(
      await (await f.fleet.forward(request(), "pool", f.legacy, () => {})).text(),
      "legacy",
    );
    await f.settle();
    assert.equal(f.calls.starts, cells, `${pressure} calls at a target of two`);
  }
});

test("the growth target never rejects extra work at the approved resource ceiling", async () => {
  const f = fixture(1, 1);
  await f.add();
  // Past a just-ready cell's slow start, which is its own limit.
  f.advance(readyAt + slowStartDoublingMs * 6);
  const responses = await Promise.all(
    Array.from({ length: 10 }, () => f.fleet.forward(request(), "pool", f.legacy, () => {})),
  );
  assert.equal(f.calls.dispatches, 10);
  assert.equal((await f.state.inspect())[0]?.active, 10);
  await Promise.all(responses.map((response) => response.body!.cancel()));
  await f.settle();
  assert.equal((await f.state.inspect())[0]?.active, 0);
});

test("an idle cell growth still asks for stays: long streams and no new calls start one cell, not one each idle timeout", async () => {
  const f = fixture(3, 2);
  await f.add();
  // Three long streams on one cell against a growth target of two: growth asks for a second cell.
  const held = await Promise.all(
    Array.from({ length: 3 }, () => f.fleet.forward(request(), "pool", f.legacy, () => {})),
  );
  // Each pass comes well past the cells' idle timeout, with no new call to keep the new cell busy.
  for (let pass = 1; pass <= 8; pass++) {
    f.advance(200 + pass * upkeepCadenceMs);
    await f.fleet.upkeep();
    await f.settle();
  }
  assert.equal(f.calls.starts, 1, "the cell growth asked for is kept, not started again");
  assert.equal((await f.state.inspect()).filter((row) => row.phase === "ready").length, 2);
  // Once the streams end nothing asks for it, and the idle cell leaves as before.
  await Promise.all(held.map((response) => response.body!.cancel()));
  await f.settle();
  for (let pass = 9; pass <= 12; pass++) {
    f.advance(200 + pass * upkeepCadenceMs);
    await f.fleet.upkeep();
    await f.settle();
  }
  assert.ok((await f.state.inspect()).filter((row) => row.phase === "ready").length < 2);
  assert.equal(f.calls.starts, 1);
});

test("a just-ready cell takes three calls at first and twice as many each ten seconds, and the rest take the root's capped route", async () => {
  const f = fixture(1, 1);
  await f.add();
  const first = await Promise.all(Array.from({ length: 4 }, () => call(f)));
  assert.equal(f.calls.dispatches, slowStartCalls);
  assert.equal(f.calls.legacy, 1);
  assert.equal((await f.state.inspect())[0]?.active, 3);
  // A catalog read takes no credential from Home, so the cell's limit never turns it away.
  const read = await f.fleet.forward(
    new Request("https://synthetic.invalid/v1/models"),
    "pool",
    f.legacy,
    () => {},
  );
  assert.equal(f.calls.dispatches, 4);
  await read.body!.cancel();
  await f.settle();
  f.advance(readyAt + slowStartDoublingMs);
  const second = await Promise.all(Array.from({ length: 4 }, () => call(f)));
  assert.equal(f.calls.dispatches, 7, "six model calls and the catalog read");
  assert.equal(f.calls.legacy, 2);
  await Promise.all([...first, ...second].map((response) => response.body!.cancel()));
  await f.settle();
  assert.equal((await f.state.inspect())[0]?.active, 0);
});

test("a cell whose Home answers slower than the target takes no call beyond what it holds until its answers are fast again", async () => {
  const f = fixture(1, 1);
  const identity = await f.add();
  f.advance(readyAt + slowStartDoublingMs * 6);
  const home = timed(f, identity);
  home(cellDispatchTargetMs * 2);
  const slow = await call(f);
  assert.equal(f.calls.dispatches, 1);
  // Held at the one call it holds: the next takes the root's capped route and nothing is sent here.
  assert.equal(await (await call(f)).text(), "legacy");
  assert.equal(f.calls.dispatches, 1);
  await slow.body!.cancel();
  await f.settle();
  // As its call ends one new call takes its place; one fast answer leaves the average over.
  home(20);
  const first = await call(f);
  assert.equal(f.calls.dispatches, 2);
  assert.equal(await (await call(f)).text(), "legacy");
  await first.body!.cancel();
  await f.settle();
  // A second fast answer brings it under: it grows back from the one call it was held at.
  const second = await call(f);
  assert.equal(f.calls.dispatches, 3);
  assert.equal(await (await call(f)).text(), "legacy", "it starts again from one call");
  f.advance(readyAt + slowStartDoublingMs * 7);
  const beside = await call(f);
  assert.equal(f.calls.dispatches, 4, "ten seconds on, two");
  assert.equal(f.calls.legacy, 3);
  await Promise.all([second, beside].map((response) => response.body!.cancel()));
  await f.settle();
  assert.equal((await f.state.inspect())[0]?.active, 0);
});

test("a held cell beside a draining one still asks growth for a cell: the draining one takes no call", async () => {
  const f = fixture(3, 15);
  const first = await f.add();
  const settled = readyAt + slowStartDoublingMs * 6;
  f.advance(settled);
  timed(f, first)(cellDispatchTargetMs * 3);
  const held = [await call(f)];
  const second = await f.add();
  held.push(await call(f));
  assert.equal(
    (await f.state.inspect()).find((row) => row.target.slotId === second.slotId)?.active,
    1,
  );
  await f.state.drain(second);
  // Past the growth throttle, so this call's own growth decides while the drain still holds its call.
  f.advance(settled + 200);
  assert.equal(await (await call(f)).text(), "legacy");
  await f.settle();
  assert.equal(f.calls.starts, 1);
  await Promise.all(held.map((response) => response.body!.cancel()));
  await f.settle();
});

test("a slow start alone asks growth for nothing: it lifts sooner than a new cell would come", async () => {
  const f = fixture(2, 15);
  await f.add();
  const held = await Promise.all(Array.from({ length: 4 }, () => call(f)));
  assert.equal(f.calls.legacy, 1);
  f.advance(400);
  assert.equal(await (await call(f)).text(), "legacy");
  await f.settle();
  f.advance(400 + upkeepCadenceMs);
  await f.fleet.upkeep();
  await f.settle();
  assert.equal(f.calls.starts, 0);
  await Promise.all(held.map((response) => response.body?.cancel()));
  await f.settle();
});

test("with ceil and the held cell's overflow both asking, a load just above the target starts one cell, not two", async () => {
  const f = fixture(3, 2);
  const first = await f.add();
  const settled = readyAt + slowStartDoublingMs * 6;
  f.advance(settled);
  const home = timed(f, first);
  home(20);
  const held = [await call(f), await call(f)];
  home(10_000);
  held.push(await call(f));
  // A fourth call finds the one cell held: three against a target of two, and the root takes it.
  f.advance(settled + 200);
  assert.equal(await (await call(f)).text(), "legacy");
  await f.settle();
  assert.equal(f.calls.starts, 1);
  // The next call takes the new cell, as live calls do; an idle extra cell would be idled out.
  held.push(await call(f));
  assert.equal(f.calls.dispatches, 4);
  // Passes inside the overflow's window and after it: the new cell takes calls, so nothing asks again.
  for (let pass = 1; pass <= 4; pass++) {
    f.advance(settled + 200 + pass * upkeepCadenceMs);
    await f.fleet.upkeep();
    await f.settle();
  }
  assert.equal(f.calls.starts, 1, "both paths ask for the same one cell");
  await Promise.all(held.map((response) => response.body!.cancel()));
  await f.settle();
});

test("a call that finds every ready cell at its own limit waits for a starting cell or the root's recovery, as when none is ready", async () => {
  const f = fixture(2, 15, { primaryHoldMs: () => 5_000 });
  await f.add();
  const held = await Promise.all(Array.from({ length: slowStartCalls }, () => call(f)));
  await f.settle();
  assert.equal(await f.fleet.primaryHoldMs(), 5_000, "the cell at its limit can't take the call");
  assert.ok((await f.fleet.coldHoldMs()) < 0, "with no cell starting there is nothing to wait for");
  const starting = f.target();
  await f.state.reserve(starting);
  await f.state.dispatch(starting);
  assert.ok((await f.fleet.coldHoldMs()) > 0, "a starting cell is worth waiting for");
  await held[0]!.body!.cancel();
  await f.settle();
  assert.equal(await f.fleet.coldHoldMs(), 0, "under its limit again, the cell takes it");
  assert.equal(await f.fleet.primaryHoldMs(), 0);
  await Promise.all(held.slice(1).map((response) => response.body!.cancel()));
  await f.settle();
});

test("a call that finds every cell held at its own limit asks growth for one more cell, and a held cell alone does not", async () => {
  const f = fixture(2, 15);
  const identity = await f.add();
  const settled = readyAt + slowStartDoublingMs * 6;
  f.advance(settled);
  timed(f, identity)(cellDispatchTargetMs * 3);
  const slow = await call(f);
  await f.settle();
  f.advance(settled + upkeepCadenceMs);
  await f.fleet.upkeep();
  await f.settle();
  assert.equal(f.calls.starts, 0, "a held cell under the growth target asks for nothing by itself");
  assert.equal(await (await call(f)).text(), "legacy");
  f.advance(settled + 2 * upkeepCadenceMs);
  await f.fleet.upkeep();
  await f.settle();
  assert.equal(f.calls.starts, 1);
  await slow.body!.cancel();
  await f.settle();
});

test("a held fleet's overflow never starts more cells than the maximum, however many calls ask at once", async () => {
  const f = fixture(2, 15);
  const first = await f.add();
  const settled = readyAt + slowStartDoublingMs * 6;
  f.advance(settled);
  timed(f, first)(cellDispatchTargetMs * 3);
  const answers = [await call(f)];
  for (let round = 1; round <= 5; round++) {
    // Every cell is slow, so each is held at what it holds; two calls and two passes ask at once.
    for (const row of await f.state.inspect())
      if (row.identity) timed(f, row.identity)(cellDispatchTargetMs * 3);
    f.advance(settled + round * upkeepCadenceMs);
    answers.push(...(await Promise.all([call(f), call(f)])));
    await Promise.all([f.fleet.upkeep(), f.fleet.upkeep(), call(f).then((a) => answers.push(a))]);
    await f.settle();
    assert.ok((await f.state.inspect()).length <= 2, `round ${round} stays within the maximum`);
  }
  assert.equal(f.calls.starts, 1, "one cell more, and none past the maximum");
  await Promise.all(answers.map((answer) => answer.body?.cancel()));
  await f.settle();
});

test("overflow asks for a cell only while a cell is held by its own limit: a busy root, or an overflow past its window, grows nothing", async () => {
  const settled = readyAt + slowStartDoublingMs * 6;
  // No cell holds anything by a limit while the root takes every call.
  const rootOnly = fixture(2, 15);
  rootOnly.advance(settled);
  for (const answer of await Promise.all(Array.from({ length: 3 }, () => call(rootOnly))))
    assert.equal(await answer.text(), "legacy");
  rootOnly.advance(settled + upkeepCadenceMs);
  await rootOnly.fleet.upkeep();
  await rootOnly.settle();
  assert.equal(rootOnly.calls.starts, 0, "a busy root alone starts no cell");
  // A held cell's overflow counts for its window only; after it an idle fleet stays as it is.
  const f = fixture(2, 15);
  const identity = await f.add();
  f.advance(settled);
  timed(f, identity)(cellDispatchTargetMs * 3);
  const slow = await call(f);
  assert.equal(await (await call(f)).text(), "legacy");
  f.advance(settled + rootWaitingMs + 1);
  await f.fleet.upkeep();
  await f.settle();
  assert.equal(f.calls.starts, 0);
  await slow.body!.cancel();
  await f.settle();
});

test("a cell that became ready answers the calls that found none before it: growth asks again only for a new one", async () => {
  const f = fixture(3, 15);
  const first = await f.add();
  const settled = readyAt + slowStartDoublingMs * 6;
  f.advance(settled);
  timed(f, first)(cellDispatchTargetMs * 3);
  const held = [await call(f)];
  f.advance(settled + 200);
  assert.equal(await (await call(f)).text(), "legacy");
  await f.settle();
  assert.equal(f.calls.starts, 1);
  // The new cell takes a call and turns slow too: it can take no more, yet no call has found no cell since it came.
  const second = (await f.state.inspect()).find((row) => row.target.slotId !== first.slotId)!;
  timed(f, second.identity!)(cellDispatchTargetMs * 3);
  held.push(await call(f));
  assert.equal(f.calls.dispatches, 2);
  f.advance(settled + 200 + upkeepCadenceMs);
  await f.fleet.upkeep();
  await f.settle();
  assert.equal(f.calls.starts, 1, "the overflow before the new cell asks for nothing more");
  await Promise.all(held.map((response) => response.body!.cancel()));
  await f.settle();
});

test("a cell's line counts only the calls that found no cell, never one another cell took", async (t) => {
  const f = fixture(2, 15);
  const [first, second] = [await f.add(), await f.add()];
  const info = t.mock.method(console, "info", () => {});
  // Two just-ready cells of three calls each: the sixth call finds the first full and the second takes it.
  const held: Response[] = [];
  for (let index = 0; index < 2 * slowStartCalls; index++) held.push(await call(f));
  assert.equal(f.calls.dispatches, 2 * slowStartCalls);
  // The seventh finds both full and only the root takes it: one turned away on each.
  assert.equal(await (await call(f)).text(), "legacy");
  await f.fleet.upkeep();
  f.advance(200 + cellMinuteMs);
  await f.fleet.upkeep();
  const lines = info.mock.calls
    .map((value) => value.arguments[0])
    .filter(
      (line): line is string =>
        typeof line === "string" && line.startsWith("POOL_FLEET_CELL_MINUTE "),
    )
    .map(
      (line) => JSON.parse(line.slice("POOL_FLEET_CELL_MINUTE ".length)) as Record<string, unknown>,
    );
  const keys = await Promise.all(
    [first, second].map(async (value) => (await slotKey(value.slotId)).slice(0, 8)),
  );
  assert.deepEqual(
    keys.map((key) => {
      const line = lines.find((value) => value.cell === key);
      return { turnedAway: line?.turnedAway, heldBy: line?.heldBy };
    }),
    [
      { turnedAway: 1, heldBy: "slow_start" },
      { turnedAway: 1, heldBy: "slow_start" },
    ],
  );
  await Promise.all(held.map((response) => response.body!.cancel()));
  await f.settle();
});

test("a cell holding a call writes one line a minute with its numbers and the CPU reading its image reports", async (t) => {
  const f = fixture(1, 1);
  const identity = await f.add();
  const started = readyAt + slowStartDoublingMs * 6;
  f.advance(started);
  const cpu = { home_ms: 21_000, node_ms: 9_000, window: 3 };
  const cell = f.cell(identity);
  cell.healthy = async () => undefined;
  cell.signals = () => ({ cpu, ready: { flips: 2, lapses: 0, stalls: 1 } });
  timed(f, identity)(400);
  const held = await call(f);
  const info = t.mock.method(console, "info", () => {});
  const lines = () =>
    info.mock.calls
      .map((value) => value.arguments[0])
      .filter(
        (line): line is string => typeof line === "string" && line.startsWith("POOL_FLEET_CELL_"),
      );
  await f.fleet.upkeep();
  f.advance(started + cellMinuteMs - 1);
  await f.fleet.upkeep();
  assert.deepEqual(lines(), []);
  f.advance(started + cellMinuteMs);
  await f.fleet.upkeep();
  assert.equal(lines().length, 1);
  const line = JSON.parse(lines()[0]!.slice("POOL_FLEET_CELL_MINUTE ".length)) as Record<
    string,
    unknown
  >;
  assert.deepEqual(line, {
    cell: (await slotKey(identity.slotId)).slice(0, 8),
    active: 1,
    limit: null,
    heldBy: null,
    turnedAway: 0,
    // Its one answer is a minute old: the average has halved six times since.
    averageMs: 6,
    waitMeanMs: 405,
    waitMaxMs: 405,
    homeMeanMs: 400,
    homeMaxMs: 400,
    requests: 1,
    timeouts: 0,
    errors: 0,
    flips: 2,
    lapses: 0,
    stalls: 1,
    cpu,
  });
  await held.body!.cancel();
  await f.settle();
  // An idle cell with nothing in its minute writes nothing more.
  f.advance(started + 3 * cellMinuteMs);
  await f.fleet.upkeep();
  await f.fleet.upkeep();
  assert.equal(lines().length, 1);
});

test("planned drain lets an accepted delayed response finish before a single retirement", async () => {
  const f = fixture();
  const identity = await f.add();
  const cell = f.cell(identity),
    header = deferred();
  const original = cell.forward;
  cell.forward = async (...args) => {
    args[3]();
    await header.promise;
    return original(args[0], args[1], args[2], () => {});
  };
  const response = f.fleet.forward(request(), "pool", f.legacy, () => {});
  // The durable reservation marks acceptance before delayed upstream headers.
  const held = deferred();
  cell.selected = async () => {
    held.resolve();
    return identity;
  };
  await held.promise;
  await f.state.drain(identity);
  await f.fleet.upkeep();
  assert.equal(f.calls.retires, 0);
  header.resolve();
  const delivered = await response;
  const terminal = delivered.text();
  f.bodies[0]!.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
  f.bodies[0]!.close();
  assert.equal(await terminal, "data: [DONE]\n\n");
  await f.settle();
  await f.fleet.upkeep();
  assert.equal(f.calls.retires, 1);
  assert.equal((await f.state.inspect()).length, 0);
});

test("lost retirement acknowledgement is inspected without repeating destruction", async () => {
  const f = fixture();
  const identity = await f.add();
  await f.state.drain(identity);
  f.loseRetirement();
  // The lost acknowledgement settles for its row; the pass itself goes on.
  await f.fleet.upkeep();
  assert.equal((await f.state.inspect())[0]?.phase, "retiring");
  await f.fleet.upkeep();
  assert.equal(f.calls.retires, 1);
  assert.equal((await f.state.inspect()).length, 0);
});

test("a failure after upstream dispatch is never retried on legacy", async () => {
  const f = fixture();
  const identity = await f.add();
  f.cell(identity).forward = async (_request, _port, _pool, beforeDispatch) => {
    beforeDispatch();
    f.calls.dispatches++;
    throw new Error("lost upstream reply");
  };
  await assert.rejects(
    f.fleet.forward(request(), "pool", f.legacy, () => {}),
    /lost upstream reply/,
  );
  assert.equal(f.calls.dispatches, 1);
  assert.equal(f.calls.legacy, 0);
  assert.equal((await f.state.inspect())[0]?.active, 0);
});

test("membership fanout includes an activated cell whose ready acknowledgement is still pending", async () => {
  const f = fixture();
  const identity = f.target();
  await f.state.reserve(identity);
  await f.state.dispatch(identity);
  f.selected.set(identity.slotId, identity);
  await f.fleet.install({
    pool: "pool",
    organization: "org",
    revision: 2,
    dirty: true,
    accounts: [],
    expiresAt: 1000,
  });
  assert.equal(f.calls.installs, 1);
});

const membership = () => ({
  pool: "pool",
  organization: "org",
  revision: 3,
  dirty: false,
  accounts: [],
  expiresAt: 1000,
});
// The controller sees a cell's install refusal the way the slot transport hands it over: a 409
// carrying the endpoint's step, reason and cause headers.
const refusal = (error: Error, step: "endpoint_health" | "endpoint_route") =>
  retainRuntimeFailure(
    new Response(null, { status: 409, headers: runtimeFailureHeaders(error, step) }),
    new SlotRefused("uncertain"),
  );
// What production's retiring cell answered: its health pre-check found no live policy lease.
const unhealthy = () => refusal(new SlotRefused("unhealthy"), "endpoint_health");
// The plugin answered and refused the policy itself, as for an older revision racing a newer one.
const policyRefused = () =>
  refusal(new ControlFailure(503, "backend_unavailable", "refused"), "endpoint_route");
const refusing = (f: ReturnType<typeof fixture>, identity: SlotIdentity, error = unhealthy()) => {
  f.cell(identity).install = async () => {
    f.calls.installs++;
    throw error;
  };
  return error;
};
const startingRow = async (f: ReturnType<typeof fixture>) => {
  const identity = f.target();
  await f.state.reserve(identity);
  await f.state.dispatch(identity);
  f.selected.set(identity.slotId, identity);
  return identity;
};

test("a retiring row is never asked for a policy, so its refusal cannot hold the fan-out", async () => {
  const f = fixture();
  const identity = await f.add();
  await f.state.drain(identity);
  f.loseRetirement();
  // The lost acknowledgement settles for its row; the pass itself goes on.
  await f.fleet.upkeep();
  assert.equal((await f.state.inspect())[0]?.phase, "retiring");
  refusing(f, identity);
  await f.fleet.install(membership());
  assert.equal(f.calls.installs, 0);
});

test("a ready row whose readiness refuses the install is fenced until the policy lands, and the fan-out still resolves", async () => {
  const f = fixture();
  const identity = await f.add();
  refusing(f, identity);
  let served = 0;
  f.cell(identity).forward = async () => {
    served++;
    return new Response("stale");
  };
  await f.fleet.install(membership());
  assert.equal(f.calls.installs, 1);
  // The install could not be made: the row stays, fenced, owing the pool's current policy.
  const row = (await f.state.inspect()).find((value) => value.identity?.slotId === identity.slotId);
  assert.equal(row?.phase, "ready");
  assert.deepEqual(
    readSuspect(row?.suspect)?.policyOwed,
    [membership().pool],
    "the row that could not take the policy owes none",
  );
  await (await f.fleet.forward(request(), "pool", f.legacy, () => {})).text();
  assert.equal(served, 0);
});

test("a ready row whose policy layer refuses the policy holds the fan-out and stays in the selection", async () => {
  const f = fixture();
  const identity = await f.add();
  const error = refusing(f, identity, policyRefused());
  await assert.rejects(f.fleet.install(membership()), (thrown) => thrown === error);
  assert.equal((await f.state.inspect())[0]?.phase, "ready");
});

test("a redrawn draining row that fails the install is never restored to serve under the old policy", async () => {
  const redrawn = async (f: ReturnType<typeof fixture>) => {
    const identity = await startingRow(f);
    await f.state.redraw(identity, undefined);
    assert.equal((await f.state.inspect())[0]?.phase, "draining");
    return identity;
  };
  // Without a refusal, upkeep restores a redrawn row when nothing else serves.
  const control = fixture(4, 1, { primaryAvailable: () => false });
  await redrawn(control);
  await control.fleet.upkeep();
  assert.equal((await control.state.inspect())[0]?.phase, "ready");

  const f = fixture(4, 1, { primaryAvailable: () => false });
  const identity = await redrawn(f);
  refusing(f, identity);
  await f.fleet.install(membership());
  await f.fleet.upkeep();
  assert.equal(
    (await f.state.inspect()).find((row) => row.identity?.slotId === identity.slotId)?.phase,
    "quarantined",
  );
});

test("a draining row that isn't redrawn settles its refusal with no quarantine and no replacement", async () => {
  const f = fixture();
  const identity = await f.add();
  await f.state.drain(identity);
  refusing(f, identity);
  await f.fleet.install(membership());
  assert.equal(f.calls.installs, 1);
  const rows = await f.state.inspect();
  assert.deepEqual(
    rows.map((row) => row.phase),
    ["draining"],
  );
});

test("a starting row that refuses the policy still holds the fan-out", async () => {
  const f = fixture();
  const identity = await startingRow(f);
  const error = refusing(f, identity);
  await assert.rejects(f.fleet.install(membership()), (thrown) => thrown === error);
});

test("a pre-dispatch selection failure releases its reservation and lets planned drain finish", async (context) => {
  const f = fixture();
  const identity = await f.add();
  const entered = deferred(),
    release = deferred(),
    fenced = deferred();
  f.cell(identity).selected = async () => {
    entered.resolve();
    await release.promise;
    throw new Error("selection unavailable");
  };
  const originalDrain = f.state.drain.bind(f.state);
  context.mock.method(f.state, "drain", async (value: SlotIdentity) => {
    const active = await originalDrain(value);
    fenced.resolve();
    return active;
  });
  const request = f.fleet.forward(
    new Request("http://pool/v1/responses"),
    undefined,
    f.legacy,
    () => {},
  );
  const rejected = assert.rejects(request, /selection unavailable/);
  await entered.promise;
  const draining = f.fleet.drain(identity);
  await fenced.promise;
  assert.equal((await f.state.inspect())[0]?.active, 1);
  release.resolve();
  await rejected;
  assert.deepEqual(await draining, { active: 0, known: true });
  assert.equal((await f.state.inspect())[0]?.active, 0);
  assert.equal(f.calls.dispatches, 0);
  assert.equal(f.calls.legacy, 0);
});

test("with no sibling, an unavailable primary still gets the request's own admission", async () => {
  const f = fixture(4, 1, { primary: "balanced", primaryAvailable: () => false });
  const response = await f.fleet.forward(request(), "pool", f.legacy, () => {});
  assert.equal(await response.text(), "legacy");
  assert.equal(f.calls.legacy, 1);
  await f.settle();
});

test("with no sibling, a primary that just failed admission is asked again, not refused", async () => {
  const f = fixture(4, 1, { primary: "balanced", primaryAvailable: () => true });
  let lapsed = true;
  const primary = async () => {
    if (lapsed) throw new Error("readiness unhealthy");
    return f.legacy();
  };
  await assert.rejects(
    f.fleet.forward(request(), "pool", primary, () => {}),
    /readiness/,
  );
  lapsed = false;
  const response = await f.fleet.forward(request(), "pool", primary, () => {});
  assert.equal(await response.text(), "legacy");
  await f.settle();
});

const served = async (response: Response, body?: ReadableStreamDefaultController<Uint8Array>) => {
  const text = response.text();
  body?.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
  body?.close();
  return text;
};

test("with production routing, a ready cell takes the call and the root serves none", async () => {
  const f = fixture(4, 1, { ...fleetRouting, primaryAvailable: () => true });
  await f.add();
  const response = await f.fleet.forward(request(), "pool", f.legacy, () => {});
  assert.equal(await served(response, f.bodies[0]), "data: [DONE]\n\n");
  assert.equal(f.calls.dispatches, 1);
  assert.equal(f.calls.legacy, 0);
  assert.equal(await f.state.primaryActive(), 0);
  await f.settle();
});

test("with production routing and no ready cell, the root serves the call", async () => {
  const f = fixture(4, 1, { ...fleetRouting, primaryAvailable: () => true });
  const response = await f.fleet.forward(request(), "pool", f.legacy, () => {});
  // A counted reservation, so a restarted controller's growth still sees the root's demand.
  assert.equal(await f.state.primaryActive(), 1);
  assert.equal(await response.text(), "legacy");
  assert.equal(f.calls.legacy, 1);
  assert.equal(f.calls.dispatches, 0);
  await f.settle();
  assert.equal(await f.state.primaryActive(), 0);
});

test("with production routing, a fenced root never fails a call a ready cell can serve", async () => {
  const f = fixture(4, 1, { ...fleetRouting, primaryAvailable: () => true });
  await f.add();
  let rootCalls = 0;
  // A Home cancelled the root's node: every call the root takes is refused.
  const fenced = async () => {
    rootCalls++;
    return Response.json({ type: "error", error: { type: "overloaded_error" } }, { status: 503 });
  };
  const responses = await Promise.all(
    Array.from({ length: 3 }, () => f.fleet.forward(request(), "pool", fenced, () => {})),
  );
  assert.equal(rootCalls, 0);
  assert.deepEqual(
    responses.map((response) => response.status),
    [200, 200, 200],
  );
  await Promise.all(responses.map((response, index) => served(response, f.bodies[index])));
  assert.equal(f.calls.dispatches, 3);
  await f.settle();
});

// The root's restart as a call sees it: the selected boot's record is gone while the new one starts.
const rootRestarting = () => {
  const refused = new SlotRefused("identity");
  rememberRuntimeFailure("endpoint_identity", refused);
  return refused;
};

test("while the root recovers, a ready cell takes the call and no call holds for the root", async () => {
  const f = fixture(4, 1, {
    ...fleetRouting,
    primaryAvailable: () => false,
    primaryHoldMs: () => 200_000,
  });
  assert.equal(await f.fleet.primaryHoldMs(), 200_000, "with no ready cell a call holds");
  await f.add();
  assert.equal(await f.fleet.primaryHoldMs(), 0, "a ready cell ends every hold");
  let rootCalls = 0;
  const response = await forwardRecoverably(
    request(),
    (current, dispatch) =>
      f.fleet.forward(
        current,
        "pool",
        async () => {
          rootCalls++;
          throw rootRestarting();
        },
        dispatch,
      ),
    () => {},
    async () => {},
    { rootHoldMs: () => f.fleet.primaryHoldMs() },
  );
  assert.equal(await served(response, f.bodies[0]), "data: [DONE]\n\n");
  assert.equal(f.calls.dispatches, 1);
  assert.equal(rootCalls, 0);
  await f.settle();
});

test("a cell that becomes ready while a call holds for the root's restart takes that call", async () => {
  const f = fixture(4, 1, {
    ...fleetRouting,
    primaryAvailable: () => false,
    primaryHoldMs: () => 200_000,
  });
  let rootCalls = 0,
    pauses = 0;
  const response = await forwardRecoverably(
    request(),
    (current, dispatch) =>
      f.fleet.forward(
        current,
        "pool",
        async () => {
          rootCalls++;
          throw rootRestarting();
        },
        dispatch,
      ),
    () => {},
    async () => {},
    {
      timing: {
        now: () => pauses * 1_000,
        pause: async () => {
          if (++pauses === 3) await f.add();
        },
      },
      rootHoldMs: () => f.fleet.primaryHoldMs(),
    },
  );
  assert.equal(await served(response, f.bodies[0]), "data: [DONE]\n\n");
  assert.equal(rootCalls, 3, "the root took every attempt until the cell was ready");
  assert.equal(f.calls.dispatches, 1);
  await f.settle();
});

test("a cell that becomes ready during a root attempt ending in the start defect takes the next attempt", async () => {
  const f = fixture(4, 1, {
    ...fleetRouting,
    primaryAvailable: () => false,
    primaryHoldMs: () => 200_000,
  });
  let rootCalls = 0;
  const response = await forwardRecoverably(
    request(),
    (current, dispatch) =>
      f.fleet.forward(
        current,
        "pool",
        async () => {
          rootCalls++;
          // The cell comes up while this root attempt finds no container to start.
          await f.add();
          const defect = new RemoteRuntimeDefect(crypto.randomUUID());
          rememberRuntimeFailure("endpoint_route", defect);
          throw defect;
        },
        dispatch,
      ),
    () => {},
    async () => {},
    { timing: { now: () => 0, pause: async () => {} }, rootHoldMs: () => f.fleet.primaryHoldMs() },
  );
  assert.equal(await served(response, f.bodies[0]), "data: [DONE]\n\n");
  assert.equal(rootCalls, 1);
  assert.equal(f.calls.dispatches, 1);
  await f.settle();
});

test("calls released together when the root serves again are all served through its fallback cap", async (context) => {
  const errors = context.mock.method(console, "error", () => {});
  let now = 0,
    serving = false;
  const f = fixture(4, 1, {
    ...fleetRouting,
    primaryAvailable: () => false,
    primaryHoldMs: () => (serving ? 0 : restartStartBoundMs - now),
  });
  const sleepers = new Set<{ at: number; wake(): void }>();
  const timing = {
    now: () => now,
    pause: (milliseconds: number) =>
      new Promise<void>((wake) => {
        sleepers.add({ at: now + milliseconds, wake });
      }),
  };
  const root = async () => {
    if (!serving) throw rootRestarting();
    return new Response("legacy");
  };
  const answers: { status: number; at: number }[] = [];
  const calls = Array.from({ length: rootFallbackBurst + 5 }, () =>
    forwardRecoverably(
      request(),
      (current, dispatch) => f.fleet.forward(current, "pool", root, dispatch),
      () => {},
      async () => {},
      { timing, rootHoldMs: () => f.fleet.primaryHoldMs() },
    ).then(async (response) => {
      answers.push({ status: response.status, at: now });
      await response.text();
    }),
  );
  // The root comes back 10 s into the hold; the cap refills at its rate from its full burst.
  for (let turn = 0; answers.length < calls.length && turn < 10_000; turn++) {
    for (let flush = 0; flush < 20; flush++) await new Promise(setImmediate);
    if (answers.length === calls.length || !sleepers.size) break;
    now = Math.min(...[...sleepers].map((sleeper) => sleeper.at));
    serving = now >= 10_000;
    f.advance(200 + now);
    for (const sleeper of sleepers)
      if (sleeper.at <= now) {
        sleepers.delete(sleeper);
        sleeper.wake();
      }
  }
  await Promise.all(calls);
  assert.deepEqual(
    answers.map((answer) => answer.status),
    Array(calls.length).fill(200),
  );
  const capped = errors.mock.calls.filter(
    (call) => call.arguments[0] === "POOL_ROOT_FALLBACK_REFUSED",
  );
  assert.ok(capped.length >= 5, `the cap refused ${capped.length} attempts`);
  const last = Math.max(...answers.map((answer) => answer.at));
  assert.ok(last < 10_000 + (5 / rootFallbackPerSecond + 2) * 1_000, `last served at ${last} ms`);
  assert.ok(last < restartStartBoundMs);
  await f.settle();
});

/**
 * A cold fleet: no cell is ready and one is starting, ready at `readyAt` or failing at `failAt`.
 * Calls arrive at their times; the root serves whatever its fallback cap admits.
 */
async function coldFleet(
  context: TestContext,
  arrivals: readonly number[],
  options: {
    readyAt?: number;
    failAt?: number;
    // A start that throws turns the row uncertain; one past its bound is quarantined instead.
    failInto?: "uncertain" | "quarantine";
    maximum?: number;
    handoverAt?: number;
    disableAt?: number;
    // The starting cell serves once ready, and its endpoint refuses its first calls before the
    // container send, as S1's lapse did; a second cell starting meanwhile is ready at its time.
    refuseFirst?: number;
    secondReadyAt?: number;
    // Fleet upkeep passes, as the controller's alarm runs them, with the demand that keeps the
    // serving cell: the fixture's frozen row clock would otherwise idle it out at once, where in
    // production a call's demand keeps it 60 s. From `healthFailsFrom` the starting cell's health
    // reads fail as its call did.
    upkeepAt?: readonly number[];
    healthFailsFrom?: number;
  } = {},
) {
  for (const method of ["error", "warn", "info"] as const)
    context.mock.method(console, method, () => {});
  let now = 0,
    enabled = true,
    handingOver = false;
  const f = fixture(options.maximum ?? 4, 25, {
    ...fleetRouting,
    primaryAvailable: () => true,
    enabled: () => enabled,
    ...(options.upkeepAt ? { recentDemandUntil: async () => Number.POSITIVE_INFINITY } : {}),
  });
  const starting = f.target();
  await f.state.reserve(starting);
  await f.state.dispatch(starting);
  const second = options.secondReadyAt === undefined ? undefined : f.target();
  if (second) {
    await f.state.reserve(second);
    await f.state.dispatch(second);
  }
  let refusals = options.refuseFirst ?? 0;
  const lapsed = () => {
    const cause = new SlotRefused("unhealthy");
    rememberRuntimeFailure("endpoint_identity", cause);
    return retainRuntimeFailure(
      runtimeErrorResponse(cause, "endpoint"),
      new SlotRefused("uncertain"),
    );
  };
  const cell = f.cell(starting);
  const forward = cell.forward;
  cell.forward = async (request, port, pool, beforeDispatch) => {
    if (refusals <= 0) return forward(request, port, pool, beforeDispatch);
    refusals--;
    beforeDispatch();
    throw lapsed();
  };
  if (options.healthFailsFrom !== undefined)
    cell.healthy = async () => {
      if (now >= options.healthFailsFrom!) throw lapsed();
      return undefined;
    };
  const upkeeps = [...(options.upkeepAt ?? [])];
  const sleepers = new Set<{ at: number; wake(): void }>();
  const timing = {
    now: () => now,
    pause: (milliseconds: number) =>
      new Promise<void>((wake) => {
        sleepers.add({ at: now + milliseconds, wake });
      }),
  };
  const answers: { status: number; waited: number }[] = [];
  const pending: Promise<void>[] = [];
  const send = (at: number) =>
    pending.push(
      forwardRecoverably(
        request(),
        (current, dispatch) =>
          f.fleet.forward(current, "pool", async () => new Response("legacy"), dispatch),
        () => {},
        async () => {},
        {
          timing,
          rootHoldMs: () => f.fleet.primaryHoldMs(),
          coldHoldMs: () => f.fleet.coldHoldMs(),
          handover: () => handingOver,
        },
      ).then((response) => {
        answers.push({ status: response.status, waited: now - at });
        void response.body?.cancel().catch(() => {});
      }),
    );
  const events = [
    options.readyAt,
    options.failAt,
    options.handoverAt,
    options.disableAt,
    options.secondReadyAt,
    ...upkeeps,
  ].filter((value): value is number => value !== undefined);
  let next = 0;
  for (let turn = 0; turn < 100_000; turn++) {
    f.advance(200 + now);
    if (options.readyAt !== undefined && now >= options.readyAt && !events.includes(-1)) {
      events.push(-1);
      if (options.refuseFirst !== undefined) f.selected.set(starting.slotId, starting);
      await f.state.ready(starting);
    }
    if (options.failAt !== undefined && now >= options.failAt && !events.includes(-2)) {
      events.push(-2);
      const [row] = await f.state.inspect();
      if (options.failInto === "uncertain") await f.state.uncertain(starting);
      else await f.state.exceed(starting, "warming", row!.phaseAt!, "start_unproven");
    }
    if (second && now >= options.secondReadyAt! && !events.includes(-3)) {
      events.push(-3);
      f.selected.set(second.slotId, second);
      await f.state.ready(second);
    }
    while (upkeeps.length && upkeeps[0]! <= now) {
      upkeeps.shift();
      await f.fleet.upkeep();
    }
    if (options.handoverAt !== undefined && now >= options.handoverAt) handingOver = true;
    if (options.disableAt !== undefined && now >= options.disableAt) enabled = false;
    while (next < arrivals.length && arrivals[next]! <= now) send(arrivals[next++]!);
    for (let flush = 0; flush < 20; flush++) await new Promise(setImmediate);
    if (next === arrivals.length && answers.length === arrivals.length) break;
    const times = [
      ...[...sleepers].map((sleeper) => sleeper.at),
      ...(next < arrivals.length ? [arrivals[next]!] : []),
      ...events.filter((at) => at > now),
    ];
    if (!times.length) break;
    now = Math.max(now, Math.min(...times));
    for (const sleeper of sleepers)
      if (sleeper.at <= now) {
        sleepers.delete(sleeper);
        sleeper.wake();
      }
  }
  await Promise.all(pending);
  await f.settle();
  return { answers, f };
}

test("a burst of 50 on a cold fleet is all served: the calls past the root's cap wait for the starting cell", async (context) => {
  // The root's cap admits 10 at once and 1.2 a second, 34 by 20 s; the rest wait for the cell.
  const { answers, f } = await coldFleet(context, Array(50).fill(0), { readyAt: 20_000 });
  assert.deepEqual(
    answers.map((answer) => answer.status),
    Array(50).fill(200),
  );
  assert.ok(f.calls.dispatches > 0, "no call reached the cell once it was ready");
  assert.ok(Math.max(...answers.map((answer) => answer.waited)) < 22_000);
});

test("a steady 3 a second on a cold fleet for 90 s is all served while the cell starts", async (context) => {
  const arrivals = Array.from({ length: 270 }, (_, index) => Math.round((index * 1_000) / 3));
  const { answers } = await coldFleet(context, arrivals, { readyAt: 70_000 });
  assert.deepEqual(
    answers.map((answer) => answer.status),
    Array(270).fill(200),
  );
});

test("a held call the first ready cell refuses before its container send is served, through that cell's fence and the root's cap", async (context) => {
  // The cap admits 34 by 20 s; the cell ready then refuses its first call (S1's lapse), which
  // fences it, while a second cell is still starting, so the other held calls keep holding.
  const { answers, f } = await coldFleet(context, Array(60).fill(0), {
    readyAt: 20_000,
    refuseFirst: 1,
    secondReadyAt: 40_000,
  });
  assert.deepEqual(
    answers.map((answer) => answer.status),
    Array(60).fill(200),
  );
  assert.ok(f.calls.dispatches > 0, "the second cell took the calls once ready");
  assert.ok(Math.max(...answers.map((answer) => answer.waited)) < 42_000);
});

// The only cell, ready as the root's cap has admitted 34, refuses its first call before the
// container send (S1's lapse), and that refusal fences it.
const fencedAtRelease = { readyAt: 20_000, refuseFirst: 1, maximum: 1 } as const;
const late = (answers: readonly { status: number; waited: number }[]) =>
  answers.filter((answer) => answer.status !== 200).map((answer) => answer.waited);

test("a cold fleet's held calls wait for their only cell while a refusal fences it, and all 80 are served", async (context) => {
  // The controller's alarm reads the cell 2 s later and the read is good, which lifts the fence.
  const { answers, f } = await coldFleet(context, Array(80).fill(0), {
    ...fencedAtRelease,
    upkeepAt: [22_000],
  });
  assert.deepEqual(
    answers.map((answer) => answer.status),
    Array(80).fill(200),
  );
  assert.ok(f.calls.dispatches > 0, "the cell took the calls once its fence lifted");
  assert.ok(Math.max(...answers.map((answer) => answer.waited)) < 23_000);
});

test("a fenced cell that is then quarantined releases the held calls at once, not before", async (context) => {
  // Its next read fails too, 7 s after the first: the second failure quarantines it.
  const { answers } = await coldFleet(context, Array(80).fill(0), {
    ...fencedAtRelease,
    healthFailsFrom: 20_000,
    upkeepAt: [27_000],
  });
  const released = late(answers);
  assert.ok(released.length > 0, "nothing can become ready, so today's answer comes");
  for (const waited of released)
    assert.ok(waited >= 27_000 && waited <= 28_000, `released at ${waited} ms`);
});

test("a fleet disable while the only cell is fenced releases the held calls at once", async (context) => {
  const { answers } = await coldFleet(context, Array(80).fill(0), {
    ...fencedAtRelease,
    disableAt: 23_000,
  });
  const released = late(answers);
  assert.ok(released.length > 0);
  for (const waited of released)
    assert.ok(waited >= 23_000 && waited <= 24_000, `released at ${waited} ms`);
});

test("a fence that neither lifts nor quarantines holds calls no longer than its fleet alarm takes to decide it", async (context) => {
  const { answers } = await coldFleet(context, Array(80).fill(0), fencedAtRelease);
  const released = late(answers);
  assert.ok(released.length > 0);
  for (const waited of released)
    assert.ok(
      waited >= 20_000 + fenceDecidedMs - 1_000 && waited <= 20_000 + fenceDecidedMs + 1_000,
      `released at ${waited} ms`,
    );
});

test("a fence whose durable record could not be written holds calls no longer than one that was", async (context) => {
  context.mock.method(console, "error", () => {});
  const f = fixture(1, 25, { ...fleetRouting, primaryAvailable: () => true });
  const ready = await f.add();
  f.cell(ready).forward = async (_request, _port, _pool, beforeDispatch) => {
    beforeDispatch();
    const cause = new SlotRefused("unhealthy");
    rememberRuntimeFailure("endpoint_identity", cause);
    throw retainRuntimeFailure(
      runtimeErrorResponse(cause, "endpoint"),
      new SlotRefused("uncertain"),
    );
  };
  f.state.suspect = () => Promise.reject(new Error("synthetic: storage unavailable"));
  await assert.rejects(f.fleet.forward(request(), "pool", f.legacy, () => {}));
  assert.equal((await f.state.inspect())[0]?.suspect, undefined, "no durable fence");
  const held = await f.fleet.coldHoldMs();
  assert.ok(held > 0 && held <= fenceDecidedMs, `held ${held} ms`);
  // The fixture's clock read 200 at the refusal; every later read keeps that start.
  f.advance(200 + fenceDecidedMs - 1);
  assert.ok((await f.fleet.coldHoldMs()) > 0);
  f.advance(200 + fenceDecidedMs + 1);
  assert.ok((await f.fleet.coldHoldMs()) < 0, "the fence's own start bounds it");
});

test("after a fresh slot's start is refused for the endpoint's deployment, growth draws again only at the next pass, and that start serves", async (context) => {
  for (const method of ["error", "warn", "info"] as const)
    context.mock.method(console, method, () => {});
  const f = fixture(4, 1, {
    ...fleetRouting,
    primaryAvailable: () => true,
    recentDemandUntil: async () => Number.POSITIVE_INFINITY,
  });
  // Growth's first draw is slot-2: its endpoint refuses the start before any send, for identity,
  // as an object on another upload does.
  const first = f.target();
  const refused = f.cell({
    ...first,
    slotId: "slot-2",
    instanceId: "instance-2",
    homePeerOrdinal: 2,
  });
  refused.start = async () => {
    const cause = new SlotRefused("identity");
    throw retainRuntimeFailure(
      runtimeErrorResponse(cause, "endpoint"),
      new SlotRefused("uncertain"),
    );
  };
  refused.unsent = async () => true;
  refused.abandon = async () => true;
  await f.fleet.upkeep();
  await f.settle();
  assert.deepEqual(await f.state.inspect(), [], "the refused slot left");
  const [end] = await f.state.recentEnds();
  assert.equal(end?.slotId, "slot-2");
  assert.equal(end?.left, "retired");
  assert.equal(end?.reason, null);
  // Its end says why, under a rule that never counts against a runtime.
  assert.equal(readFailure(end?.failure)?.rule, "deployment");
  // Past growth's own throttle but inside the pass, nothing more is drawn.
  f.advance(200 + upkeepCadenceMs / 2);
  await f.fleet.upkeep();
  await f.settle();
  assert.deepEqual(await f.state.inspect(), []);
  assert.equal(f.calls.starts, 0);
  // At the next pass the endpoint accepts, as once both run one release, and that start serves.
  f.advance(200 + upkeepCadenceMs);
  await f.fleet.upkeep();
  await f.settle();
  const rows = await f.state.inspect();
  assert.equal(f.calls.starts, 1);
  assert.deepEqual(
    rows.map((row) => [row.target.slotId, row.phase]),
    [["slot-3", "ready"]],
  );
});

test("a full fleet grows again at the next pass once a deferred start frees its place", async (context) => {
  for (const method of ["error", "warn", "info"] as const)
    context.mock.method(console, method, () => {});
  const f = fixture(1, 1, {
    ...fleetRouting,
    primaryAvailable: () => true,
    recentDemandUntil: async () => Number.POSITIVE_INFINITY,
  });
  // Growth's first draw (slot-2) loses its start's reply, so its row goes uncertain and fills the
  // fleet's one place. Its first observation finds nothing; its second retries the start, which the
  // endpoint refuses for identity.
  const first = f.target();
  const lost = f.cell({ ...first, slotId: "slot-2", instanceId: "instance-2", homePeerOrdinal: 2 });
  lost.start = async () => {
    throw new Error("synthetic: reply lost");
  };
  let observations = 0;
  lost.observe = async () => {
    if (++observations === 1) return undefined;
    throw retainRuntimeFailure(
      runtimeErrorResponse(new SlotRefused("identity"), "endpoint"),
      new SlotRefused("uncertain"),
    );
  };
  lost.unsent = async () => true;
  lost.abandon = async () => true;
  const pass = async (index: number) => {
    f.advance(200 + index * upkeepCadenceMs);
    await f.fleet.upkeep();
    await f.settle();
    return (await f.state.inspect()).map((row) => [row.target.slotId, row.phase]);
  };
  assert.deepEqual(await pass(0), [["slot-2", "uncertain"]]);
  // Growth finds the fleet full while the row holds its one place.
  assert.deepEqual(await pass(1), [["slot-2", "uncertain"]]);
  assert.deepEqual(await pass(2), [], "the deferred start left");
  await pass(3);
  assert.deepEqual(await pass(4), [["slot-3", "ready"]], "growth stayed off after the deferral");
});

test("a start refused for identity at any other step keeps its quarantine", async (context) => {
  for (const method of ["error", "warn", "info"] as const)
    context.mock.method(console, method, () => {});
  const f = fixture(4, 1, {
    ...fleetRouting,
    primaryAvailable: () => true,
    recentDemandUntil: async () => Number.POSITIVE_INFINITY,
  });
  const first = f.target();
  const refused = f.cell({
    ...first,
    slotId: "slot-2",
    instanceId: "instance-2",
    homePeerOrdinal: 2,
  });
  refused.start = async () => {
    const cause = new SlotRefused("identity");
    rememberRuntimeFailure("endpoint_identity", cause);
    throw retainRuntimeFailure(
      runtimeErrorResponse(cause, "endpoint"),
      new SlotRefused("uncertain"),
    );
  };
  refused.unsent = async () => true;
  refused.abandon = async () => true;
  await f.fleet.upkeep();
  await f.settle();
  const [row] = await f.state.inspect();
  assert.equal(row?.phase, "quarantined");
  assert.equal(row?.reason, "start_unproven");
  assert.equal(readFailure(row?.failure)?.rule, "evidence");
});

test("a cell whose quarantine is still being written holds no call", async (context) => {
  context.mock.method(console, "error", () => {});
  const f = fixture(1, 25, { ...fleetRouting, primaryAvailable: () => true });
  const ready = await f.add();
  // A call that fails after its send is evidence; its quarantine's durable write never lands.
  f.cell(ready).forward = async (_request, _port, _pool, beforeDispatch) => {
    beforeDispatch();
    throw new Error("Network connection lost.");
  };
  f.state.quarantine = () => new Promise(() => {});
  assert.equal(await f.fleet.coldHoldMs(), 0);
  void f.fleet.forward(request(), "pool", f.legacy, () => {}).catch(() => {});
  for (let flush = 0; flush < 20; flush++) await new Promise(setImmediate);
  assert.equal((await f.state.inspect())[0]?.phase, "ready", "the durable row still reads ready");
  assert.ok((await f.fleet.coldHoldMs()) < 0, "a quarantined cell can't become ready");
});

test("a cold start that fails releases the held calls to today's answer, inside the bound", async (context) => {
  // At its maximum, the fleet can't start another cell, so nothing can become ready.
  // The cap admits 46 by 30 s; the other 14 are still held when the start fails.
  const { answers } = await coldFleet(context, Array(60).fill(0), { failAt: 30_000, maximum: 1 });
  assert.equal(answers.filter((answer) => answer.status === 200).length >= 10, true);
  const refused = answers.filter((answer) => answer.status !== 200);
  assert.ok(refused.length > 0, "every call was served with nothing able to become ready");
  for (const answer of refused) assert.ok(answer.waited < 32_000, `held ${answer.waited} ms`);
});

test("a cold start that fails into uncertain releases the held calls at once: a failed start re-arms no bound", async (context) => {
  const { answers } = await coldFleet(context, Array(60).fill(0), {
    failAt: 30_000,
    failInto: "uncertain",
    maximum: 1,
  });
  const refused = answers.filter((answer) => answer.status !== 200);
  assert.ok(refused.length > 0, "every call was served with nothing able to become ready");
  for (const answer of refused) assert.ok(answer.waited < 32_000, `held ${answer.waited} ms`);
});

test("a growth whose start hangs past its bound holds nothing more", async (context) => {
  for (const method of ["error", "warn", "info"] as const)
    context.mock.method(console, method, () => {});
  const f = fixture(4, 25, { ...fleetRouting, primaryAvailable: () => true });
  // The first target growth draws, with a start that never returns.
  const first = {
    format: "pool-runtime-slot-v1" as const,
    controllerId: "controller",
    slotId: "slot-1",
    applicationId: "blue",
    applicationVersion: "1",
    instanceId: "instance-1",
    imageDigest: `sha256:${"a".repeat(64)}`,
    imageInput: "image",
    homePeerOrdinal: 1,
    bootId: "boot-1",
  };
  f.cell(first).start = () => new Promise<SlotIdentity>(() => {});
  // Enough load for growth to want one cell.
  f.pressure(25);
  const response = await f.fleet.forward(
    request(),
    "pool",
    async () => new Response("legacy"),
    () => {},
  );
  void response.body?.cancel().catch(() => {});
  for (let flush = 0; flush < 20; flush++) await new Promise(setImmediate);
  assert.ok((await f.fleet.coldHoldMs()) > 0, "a start under way held nothing");
  f.advance(200 + restartStartBoundMs + 10_000);
  assert.ok(
    (await f.fleet.coldHoldMs()) < 0,
    "a hanging growth still holds calls past one start bound",
  );
});

test("calls a root recovery released keep its cap waits when a cold start then fails", async (context) => {
  context.mock.method(console, "error", () => {});
  let now = 0,
    serving = false;
  const f = fixture(1, 1, {
    ...fleetRouting,
    primaryAvailable: () => false,
    primaryHoldMs: () => (serving ? 0 : restartStartBoundMs - now),
  });
  const starting = f.target();
  await f.state.reserve(starting);
  await f.state.dispatch(starting);
  const sleepers = new Set<{ at: number; wake(): void }>();
  const timing = {
    now: () => now,
    pause: (milliseconds: number) =>
      new Promise<void>((wake) => {
        sleepers.add({ at: now + milliseconds, wake });
      }),
  };
  const root = async () => {
    if (!serving) throw rootRestarting();
    return new Response("legacy");
  };
  const answers: number[] = [];
  const calls = Array.from({ length: 40 }, () =>
    forwardRecoverably(
      request(),
      (current, dispatch) => f.fleet.forward(current, "pool", root, dispatch),
      () => {},
      async () => {},
      {
        timing,
        rootHoldMs: () => f.fleet.primaryHoldMs(),
        coldHoldMs: () => f.fleet.coldHoldMs(),
      },
    ).then(async (response) => {
      answers.push(response.status);
      await response.text();
    }),
  );
  let failed = false;
  for (let turn = 0; answers.length < calls.length && turn < 10_000; turn++) {
    for (let flush = 0; flush < 20; flush++) await new Promise(setImmediate);
    if (answers.length === calls.length || !sleepers.size) break;
    now = Math.min(...[...sleepers].map((sleeper) => sleeper.at));
    // The root serves again at 10 s; the cold start fails at 20 s, with no room for another.
    serving = now >= 10_000;
    if (!failed && now >= 20_000) {
      failed = true;
      const [row] = await f.state.inspect();
      await f.state.exceed(starting, "warming", row!.phaseAt!, "start_unproven");
    }
    f.advance(200 + now);
    for (const sleeper of sleepers)
      if (sleeper.at <= now) {
        sleepers.delete(sleeper);
        sleeper.wake();
      }
  }
  await Promise.all(calls);
  assert.deepEqual(answers, Array(calls.length).fill(200));
  await f.settle();
});

for (const [name, option] of [
  ["a code handover", "handoverAt"],
  ["a fleet disable", "disableAt"],
] as const)
  test(`${name} during a cold hold ends it at once, so nothing waits on held calls`, async (context) => {
    // The cap admits 22 by 10 s; the other 38 are still held then.
    const { answers } = await coldFleet(context, Array(60).fill(0), {
      readyAt: 60_000,
      [option]: 10_000,
    });
    const refused = answers.filter((answer) => answer.status !== 200);
    assert.ok(refused.length > 0);
    for (const answer of refused) assert.ok(answer.waited < 12_000, `held ${answer.waited} ms`);
  });

test("a call holds for cold starts at most one start bound from its first hold, past its own deadline too", async (context) => {
  // Starts that keep failing and being replaced read a fresh bound each time; the call's own does not.
  // Its own 200 s deadline runs on the mocked timers, moved with the pauses.
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const timing = {
    now: () => now,
    pause: async (milliseconds: number) => {
      now += milliseconds;
      context.mock.timers.tick(milliseconds);
    },
  };
  const response = await forwardRecoverably(
    request(),
    async () => markRootFallbackCap(new Response(null, { status: 503 }), 1_000),
    () => {},
    async () => {},
    { timing, coldHoldMs: async () => restartStartBoundMs },
  );
  assert.equal(response.status, 503);
  assert.ok(
    now >= restartStartBoundMs - 1_000 && now <= restartStartBoundMs + 1_000,
    `answered after ${now} ms`,
  );
});

test("with production routing, a recovered root's calls are counted reservations again", async () => {
  let recovered = false;
  const f = fixture(4, 1, {
    ...fleetRouting,
    primaryAvailable: () => true,
    recoverPrimary: async () => {
      if (!recovered) throw new Error("synthetic failed recovery");
    },
  });
  // A failed root call marks the root failed, and a failed recovery leaves it so.
  await assert.rejects(
    f.fleet.forward(
      request(),
      "pool",
      async () => {
        throw new Error("synthetic root failure");
      },
      () => {},
    ),
  );
  await f.settle();
  const fallback = await f.fleet.forward(request(), "pool", f.legacy, () => {});
  assert.equal(await f.state.primaryActive(), 0, "a failed root serves only through the fallback");
  await fallback.text();
  await f.settle();
  // A recovery that succeeds clears the failure: growth sees the root's calls again.
  recovered = true;
  await f.fleet.recoverPrimary();
  const counted = await f.fleet.forward(request(), "pool", f.legacy, () => {});
  assert.equal(await f.state.primaryActive(), 1);
  await counted.text();
  await f.settle();
  assert.equal(await f.state.primaryActive(), 0);
});

test("an answer the runtime can resume names that runtime as its resume target, and nothing else does", async () => {
  const f = fixture(3, 1);
  const identity = await f.add();
  const cell = f.cell(identity);
  cell.forward = async (_request, _port, _pool, beforeDispatch) => {
    beforeDispatch();
    return new Response("runtime", { headers: { "X-Basalt-Resume": "v1" } });
  };
  const fromRuntime = await f.fleet.forward(request(), "pool", f.legacy, () => {});
  assert.deepEqual(decodeResumeTarget(fromRuntime.headers.get("X-Basalt-Resume-Target")), {
    kind: "runtime",
    identity,
  });
  assert.equal(await fromRuntime.text(), "runtime");
  cell.forward = async (_request, _port, _pool, beforeDispatch) => {
    beforeDispatch();
    return new Response("plain");
  };
  const plain = await f.fleet.forward(request(), "pool", f.legacy, () => {});
  assert.equal(plain.headers.get("X-Basalt-Resume-Target"), null);
  await plain.text();
  await f.settle();

  const alone = fixture();
  const fromPrimary = await alone.fleet.forward(
    request(),
    "pool",
    async () => new Response("legacy", { headers: { "X-Basalt-Resume": "v1" } }),
    () => {},
  );
  assert.equal(fromPrimary.headers.get("X-Basalt-Resume-Target"), "primary");
  await fromPrimary.text();
  await alone.settle();
});

test("a runtime whose front layer fails keeps serving: no quarantine and no recovery", async () => {
  const f = fixture(3, 1);
  const identity = await f.add();
  const lost = new Error("Network connection lost.");
  rememberRuntimeFailure("resume_layer", lost);
  f.cell(identity).forward = async (_request, _port, _pool, beforeDispatch) => {
    beforeDispatch();
    throw lost;
  };
  await assert.rejects(
    f.fleet.forward(request(), "pool", f.legacy, () => {}),
    lost,
  );
  await f.settle();
  assert.ok((await f.state.inspect()).every((row) => row.phase !== "quarantined"));

  let recoveries = 0;
  await assert.rejects(
    forwardRecoverably(
      request(),
      async () => {
        throw lost;
      },
      () => {},
      async () => {
        recoveries++;
      },
    ),
    lost,
  );
  assert.equal(recoveries, 0);
});

test("with production routing and no ready cell, the root's answers resume on the root and its front layer never fails it", async () => {
  let recoveries = 0;
  const f = fixture(4, 1, {
    ...fleetRouting,
    primaryAvailable: () => true,
    recoverPrimary: async () => {
      recoveries++;
    },
  });
  const resumable = await f.fleet.forward(
    request(),
    "pool",
    async () => new Response("legacy", { headers: { "X-Basalt-Resume": "v1" } }),
    () => {},
  );
  assert.equal(resumable.headers.get("X-Basalt-Resume-Target"), "primary");
  assert.equal(await resumable.text(), "legacy");
  await f.settle();
  // The root's front layer fails: the call fails, but the root is neither failed nor recovered.
  const lost = new Error("Network connection lost.");
  rememberRuntimeFailure("resume_layer", lost);
  await assert.rejects(
    f.fleet.forward(
      request(),
      "pool",
      async () => {
        throw lost;
      },
      () => {},
    ),
    lost,
  );
  await f.settle();
  assert.equal(recoveries, 0);
  const next = await f.fleet.forward(request(), "pool", f.legacy, () => {});
  assert.equal(await f.state.primaryActive(), 1, "the root still takes counted calls");
  assert.equal(await next.text(), "legacy");
  await f.settle();
});

test("a marked answer cut mid-body never counts against its runtime, and logs one line", async (context) => {
  const log = context.mock.method(console, "error", () => {});
  const f = fixture(3, 1);
  const identity = await f.add();
  const cell = f.cell(identity);
  const forward = cell.forward;
  cell.forward = async (...args) => {
    const answer = await forward(...args);
    return new Response(answer.body, { headers: { "X-Basalt-Resume": "v1" } });
  };
  const marked = await f.fleet.forward(request(), "pool", f.legacy, () => {});
  const cut = marked.text();
  f.bodies[0]!.error(new Error("Network connection lost."));
  await assert.rejects(cut);
  await f.settle();
  assert.ok((await f.state.inspect()).every((row) => row.phase !== "quarantined"));
  const lines = log.mock.calls.filter((call) => call.arguments[0] === "POOL_RESUMABLE_STREAM_CUT");
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(String(lines[0]!.arguments[1]))), [
    "slot",
    "instance",
    "kind",
  ]);

  // The same cut on an answer the layer did not mark is the runtime's failure, as today.
  cell.forward = forward;
  const plain = await f.fleet.forward(request(), "pool", f.legacy, () => {});
  const plainCut = plain.text();
  f.bodies[1]!.error(new Error("Network connection lost."));
  await assert.rejects(plainCut);
  await f.settle();
  assert.ok((await f.state.inspect()).some((row) => row.phase === "quarantined"));
});

const burst = async (f: ReturnType<typeof fixture>, size: number) =>
  Promise.all(
    Array.from({ length: size }, async () => {
      const response = await f.fleet.forward(request(), "pool", f.legacy, () => {});
      return {
        status: response.status,
        retryAfter: response.headers.get("Retry-After"),
        unsent: response.headers.get("X-Signalbox-Controller-Unsent"),
        body: await response.text(),
      };
    }),
  );

test("with no ready cell, a burst sends the root at most its fallback bucket; the rest are refused unsent", async (context) => {
  const log = context.mock.method(console, "error", () => {});
  const f = fixture(4, 1, { ...fleetRouting, primaryAvailable: () => true });
  const answers = await burst(f, 25);
  assert.equal(f.calls.legacy, rootFallbackBurst, "the root takes only the bucket");
  const refused = answers.filter((answer) => answer.status === 503);
  assert.equal(refused.length, 25 - rootFallbackBurst);
  // The retryable answer clients already follow, marked unsent so the entry re-sends a held call.
  assert.ok(refused.every((answer) => answer.retryAfter === "1" && answer.unsent === "1"));
  assert.equal(f.calls.dispatches, 0);
  const lines = log.mock.calls.filter((call) => call.arguments[0] === "POOL_ROOT_FALLBACK_REFUSED");
  assert.equal(lines.length, 25 - rootFallbackBurst);
  await f.settle();
  assert.equal(await f.state.primaryActive(), 0, "a refused call holds no root reservation");
});

test("a model catalog read never takes a root fallback token", async (context) => {
  context.mock.method(console, "error", () => {});
  const f = fixture(4, 1, { ...fleetRouting, primaryAvailable: () => true });
  const reads = await Promise.all(
    Array.from({ length: rootFallbackBurst + 5 }, async () => {
      const response = await f.fleet.forward(
        new Request("https://synthetic.invalid/v1/models"),
        "pool",
        f.legacy,
        () => {},
      );
      await response.text();
      return response.status;
    }),
  );
  assert.ok(reads.every((status) => status === 200));
  assert.equal(f.calls.legacy, rootFallbackBurst + 5);
  await f.settle();
});

test("a call the fleet refuses for capacity takes a root fallback token too", async (context) => {
  context.mock.method(console, "error", () => {});
  // No primary route: with no cell, acquire refuses for capacity and the call goes to the root.
  const f = fixture(4, 1, { primaryAvailable: () => false });
  const answers = await burst(f, 15);
  assert.equal(f.calls.legacy, rootFallbackBurst);
  assert.equal(answers.filter((answer) => answer.status === 503).length, 15 - rootFallbackBurst);
  await f.settle();
});

test("the root fallback refills at its rate, and a ready cell ends its effect", async (context) => {
  context.mock.method(console, "error", () => {});
  const f = fixture(4, 1, { ...fleetRouting, primaryAvailable: () => true });
  await burst(f, rootFallbackBurst + 1);
  assert.equal(f.calls.legacy, rootFallbackBurst);
  // A second at 1.2 a second earns one call back, and only one.
  f.advance(200 + 1_000);
  const next = await burst(f, 2);
  assert.deepEqual(next.map((answer) => answer.status).sort(), [200, 503]);
  assert.equal(f.calls.legacy, rootFallbackBurst + 1);
  await f.settle();
  // With a ready cell the root is no longer the fallback: every call is served, none refused.
  await f.add();
  const responses = await Promise.all(
    Array.from({ length: 3 }, () => f.fleet.forward(request(), "pool", f.legacy, () => {})),
  );
  assert.deepEqual(
    responses.map((response) => response.status),
    [200, 200, 200],
  );
  assert.equal(f.calls.dispatches, 3);
  await Promise.all(responses.map((response, index) => served(response, f.bodies[index])));
  await f.settle();
});

test("a refused call still asks the fleet to grow", async (context) => {
  context.mock.method(console, "error", () => {});
  const f = fixture(4, 1, { ...fleetRouting, primaryAvailable: () => true });
  await burst(f, rootFallbackBurst);
  await f.settle();
  assert.equal(f.calls.starts, 0, "no pressure yet, so no growth");
  // Past the growth throttle, with demand, the only call is one the root's bucket refuses.
  f.pressure(3);
  f.advance(500);
  const [refused] = await burst(f, 1);
  assert.equal(refused!.status, 503);
  await f.settle();
  assert.ok(f.calls.starts >= 1, "the refused call still started a cell");
});

test("a root call that fails before its send gives its fallback token back", async (context) => {
  context.mock.method(console, "error", () => {});
  for (const primary of [
    { ...fleetRouting, primaryAvailable: () => true },
    { primaryAvailable: () => false },
  ]) {
    const f = fixture(4, 1, primary);
    // The root is briefly unhealthy: each call fails before it reaches anything, as retries do.
    const unsent = async () => {
      throw new Error("synthetic root readiness refused");
    };
    for (let attempt = 0; attempt < rootFallbackBurst + 5; attempt++)
      await assert.rejects(f.fleet.forward(request(), "pool", unsent, () => {}));
    // None of them cost the root anything, so a fresh burst still gets the whole bucket.
    const answers = await burst(f, rootFallbackBurst);
    assert.ok(answers.every((answer) => answer.status === 200));
    await f.settle();
  }
});

test("a video status poll is a model call and takes a root fallback token", async (context) => {
  context.mock.method(console, "error", () => {});
  const f = fixture(4, 1, { ...fleetRouting, primaryAvailable: () => true });
  const polls = await Promise.all(
    Array.from({ length: rootFallbackBurst + 5 }, async () => {
      const response = await f.fleet.forward(
        new Request("https://synthetic.invalid/v1/videos/video_1"),
        "pool",
        f.legacy,
        () => {},
      );
      await response.text();
      return response.status;
    }),
  );
  assert.equal(f.calls.legacy, rootFallbackBurst);
  assert.equal(polls.filter((status) => status === 503).length, 5);
  await f.settle();
});

test("a clock that steps back never earns the same span twice", async (context) => {
  context.mock.method(console, "error", () => {});
  const f = fixture(4, 1, { ...fleetRouting, primaryAvailable: () => true });
  await burst(f, rootFallbackBurst);
  f.advance(200 + 834);
  assert.deepEqual(
    (await burst(f, 1)).map((answer) => answer.status),
    [200],
  );
  // The clock steps back, and a call at that moment must not rewind the bucket's own time.
  f.advance(200);
  assert.deepEqual(
    (await burst(f, 1)).map((answer) => answer.status),
    [503],
  );
  f.advance(200 + 834);
  assert.deepEqual(
    (await burst(f, 1)).map((answer) => answer.status),
    [503],
  );
  await f.settle();
});

test(
  "while the root starts, at most a burst of counted calls wait for it, so they never all send at once",
  { timeout: 5_000 },
  async (context) => {
    context.mock.method(console, "error", () => {});
    const f = fixture(4, 1, { ...fleetRouting, primaryAvailable: () => true });
    const started = deferred<void>();
    let entered = 0;
    // The root's warm-up: calls wait here before their send.
    const starting = async (_request: Request, beforeDispatch: () => void) => {
      entered++;
      await started.promise;
      beforeDispatch();
      return new Response("legacy");
    };
    const waiting = Array.from({ length: rootFallbackBurst }, () =>
      f.fleet.forward(request(), "pool", starting, () => {}),
    );
    // A bounded wait: a call that went anywhere but the root never enters, and the test says so.
    for (let turn = 0; entered < rootFallbackBurst; turn++) {
      assert.ok(
        turn < warmUpTurns,
        `${entered} of ${rootFallbackBurst} calls reached the root's warm-up`,
      );
      await new Promise((resolve) => setImmediate(resolve));
    }
    // The bucket refills while they wait, yet no more calls may queue behind the warm-up.
    f.advance(200 + 20_000);
    const pending = Array.from({ length: 5 }, () =>
      f.fleet.forward(request(), "pool", starting, () => {}),
    );
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(entered, rootFallbackBurst, "no call joined the queue behind the warm-up");
    const later = await Promise.all(pending);
    assert.ok(later.every((response) => response.status === 503));
    started.resolve();
    const served = await Promise.all(waiting);
    assert.ok(served.every((response) => response.status === 200));
    // The wait earned nothing for the moment it ends: the root never sees more than a burst at once.
    const after = await burst(f, 5);
    assert.ok(after.every((answer) => answer.status === 503));
    await Promise.all([...served, ...later].map((response) => response.text()));
    await f.settle();
  },
);

test("a root call that fails after its send keeps its token spent", async (context) => {
  context.mock.method(console, "error", () => {});
  const f = fixture(4, 1, { ...fleetRouting, primaryAvailable: () => true });
  const failsAfterSend = async (_request: Request, beforeDispatch: () => void) => {
    beforeDispatch();
    throw new Error("synthetic failure after the send");
  };
  for (let call = 0; call < rootFallbackBurst; call++)
    await assert.rejects(f.fleet.forward(request(), "pool", failsAfterSend, () => {}));
  // It may have run: no refund, so the next call finds the bucket empty.
  assert.deepEqual(
    (await burst(f, 1)).map((answer) => answer.status),
    [503],
  );
  await f.settle();
});

test("growth logs its refusal once per change of reason, and again after a launch", async (context) => {
  const f = fixture(3, 1);
  const log = context.mock.method(console, "warn", () => {});
  // Each growth reserves once and stops at the first refusal; "ok" lets one launch through.
  const script: (SlotRefused["reason"] | "ok")[] = [
    "identity",
    "identity",
    "selection",
    "ok",
    "identity",
  ];
  const reserve = f.state.reserve.bind(f.state);
  context.mock.method(f.state, "reserve", async (...args: Parameters<typeof f.state.reserve>) => {
    const next = script.shift();
    if (next && next !== "ok") throw new SlotRefused(next);
    return reserve(...args);
  });
  // Upkeep runs growth; a request would route to the launched cell, whose body stays open.
  const pass = async (at: number, pressure: number) => {
    f.pressure(pressure);
    f.advance(at);
    await f.fleet.upkeep();
    await f.settle();
  };
  for (const at of [300, 500, 700, 900]) await pass(at, 3);
  // A pass that ends with nothing to do clears the refusal too, so the same reason logs again.
  await pass(1100, 0);
  script.push("identity");
  await pass(1300, 3);
  // A local refusal carries no runtime step or cause: its own reason and class say why.
  const local = (reason: SlotRefused["reason"]) => [
    "POOL_FLEET_GROWTH_REFUSED",
    { step: null, reason, cause: null, error: "SlotRefused" },
  ];
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments),
    [local("identity"), local("selection"), local("identity"), local("identity")],
  );
  assert.equal(f.calls.starts, 1);
});

test("growth keeps a provider refusal's closed code, read and reason beside its class", async (context) => {
  const f = fixture(3, 1);
  const log = context.mock.method(console, "warn", () => {});
  let refuse = true;
  const reserve = f.state.reserve.bind(f.state);
  context.mock.method(f.state, "reserve", async (...args: Parameters<typeof f.state.reserve>) => {
    if (refuse) throw new ProviderObservationRefused({ reason: "fetch_failed" });
    return reserve(...args);
  });
  f.pressure(3);
  f.advance(300);
  await f.fleet.upkeep();
  await f.settle();
  refuse = false;
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments),
    [
      [
        "POOL_FLEET_GROWTH_REFUSED",
        {
          step: null,
          reason: "fetch_failed",
          cause: null,
          error: "ProviderObservationRefused",
          provider: "provider_fetch_failed",
          read: null,
        },
      ],
    ],
  );
});

test("growth logs the runtime's step, reason and cause with the error's class, and again when any of them changes", async (context) => {
  const f = fixture(3, 1);
  const log = context.mock.method(console, "warn", () => {});
  // As the slot transport keeps a refusal's closed fields from the endpoint's answer.
  const answered = (
    error: Error,
    ...sources: [Error, "endpoint_route" | "endpoint_admission"][]
  ) => {
    const headers = new Headers();
    for (const [source, step] of sources)
      for (const [name, value] of Object.entries(runtimeFailureHeaders(source, step)))
        headers.set(name, value);
    return retainRuntimeFailure(new Response(null, { status: 409, headers }), error);
  };
  const identity = new SlotRefused("identity");
  const script = [
    answered(new SlotRefused("uncertain"), [identity, "endpoint_route"]),
    answered(new SlotRefused("uncertain"), [identity, "endpoint_route"]),
    // The deadline gives the cause; the identity refusal's step and reason override its own.
    answered(
      new SlotRefused("uncertain"),
      [new PoolStartupDeadline(), "endpoint_route"],
      [identity, "endpoint_route"],
    ),
    answered(
      new FleetRefused("uncertain"),
      [new PoolStartupDeadline(), "endpoint_route"],
      [identity, "endpoint_route"],
    ),
    answered(
      new FleetRefused("uncertain"),
      [new PoolStartupDeadline(), "endpoint_admission"],
      [identity, "endpoint_admission"],
    ),
    new TypeError("synthetic refusal text that never reaches a log"),
  ];
  context.mock.method(f.state, "reserve", async () => {
    throw script.shift();
  });
  for (let pass = 1; pass <= 6; pass++) {
    f.pressure(3);
    f.advance(200 * (pass + 1));
    await f.fleet.upkeep();
    await f.settle();
  }
  const fields = (step: string, cause: string | null, error: string) => ({
    step,
    reason: "slot_identity",
    cause,
    error,
  });
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments[1]),
    [
      fields("endpoint_route", null, "SlotRefused"),
      fields("endpoint_route", "startup_deadline", "SlotRefused"),
      fields("endpoint_route", "startup_deadline", "FleetRefused"),
      fields("endpoint_admission", "startup_deadline", "FleetRefused"),
      { step: null, reason: null, cause: null, error: "Error" },
    ],
  );
  assert.doesNotMatch(JSON.stringify(log.mock.calls), /synthetic refusal text/u);
});
