/**
 * Each step's worst case, measured: the step's own code and the real Boat client run on a virtual
 * clock against Boat at its slowest (`test/slow-boat.ts`), and the time that took, with the step's
 * start allowance, has to fit the limit the workflow gives that step. A wait the code gains moves
 * the number by itself; no total is written down anywhere else.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { boatClient, boatTimings, deleteRoomMs } from "./boat.ts";
import { TeardownStopped, type ScratchAccount } from "./cloudflare.ts";
import { endOfRun, exitStage, teardownMs } from "./exit-run.ts";
import { scratchMachine } from "./machine/admin.ts";
import { recordMachine } from "./machine-ids.ts";
import { operate } from "./operate.ts";
import { machineName, stepStartAllowanceMs } from "./settings.ts";
import { StackCut, teardownBudgetMs } from "./stack-child.ts";
import { sweepBoat, sweepStep } from "./sweep.ts";
import { slowBoat, virtualClock, type SlowMachine } from "./test/slow-boat.ts";

const { parse } = createRequire(new URL("../architecture/package.json", import.meta.url))("yaml");
type Step = { name?: string; run?: string; "timeout-minutes"?: number };
const workflow = parse(
  readFileSync(new URL("../../.github/workflows/route-scratch.yml", import.meta.url), "utf8"),
) as { jobs: Record<string, { steps?: Step[] }> };
const limitMs = (job: string, name: string) => {
  const minutes = workflow.jobs[job]?.steps?.find((step) => step.name === name)?.[
    "timeout-minutes"
  ];
  assert.ok(minutes !== undefined, `${job}: "${name}" has a limit of its own`);
  return minutes * 60_000;
};
const sweepStepName = "Sweep and read back that Boat holds no machine of this test";

const runName = machineName("77", "1");
const probeName = `${runName}-probe`;
const machine = (id: string, name: string, state: SlowMachine["state"], listed: boolean) => ({
  id,
  name,
  state,
  listed,
});

async function withRunnerTemp<A>(work: (runnerTemp: string) => Promise<A>) {
  const runnerTemp = await mkdtemp(join(tmpdir(), "route-scratch-worst-"));
  try {
    return await work(runnerTemp);
  } finally {
    await rm(runnerTemp, { recursive: true, force: true });
  }
}

/**
 * The destroy step as run.ts runs it: the state read, then operate's destroy with the teardown's
 * deadline set after it. The stack's destroy and the Cloudflare teardown are the stage-1 rig's,
 * held to their own deadline by its code and tests; here each runs right up to it.
 */
async function measureDestroy(machines: readonly SlowMachine[]) {
  return withRunnerTemp(async (runnerTemp) => {
    // A real run's order: the probe step records its machine first, then the run step its own.
    for (const held of machines) await recordMachine(runnerTemp, held.id, held.name);
    const clock = virtualClock();
    const boat = slowBoat(clock, machines);
    const env = {
      BOAT_API_TOKEN: "boat_test",
      RUNNER_TEMP: runnerTemp,
      GITHUB_RUN_ID: "77",
      GITHUB_RUN_ATTEMPT: "1",
    };
    const exit = await exitStage("test-route-scratch-2", "destroy", env, boat.fetch, clock);
    assert.ok(exit);
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const started = clock.now();
    await exit.reachedByDestroy(log);
    const deadline = clock.now() + teardownBudgetMs;
    const untilDeadline = (at: number) => clock.advance(Math.max(0, at - clock.now()));
    const account: ScratchAccount = {
      deadline,
      inventory: async () => {
        throw new Error("no inventory in a destroy");
      },
      origin: async () => {
        throw new Error("no origin in a destroy");
      },
      destroy: async () => {
        untilDeadline(deadline);
        throw new TeardownStopped(new Error("stopped at its deadline"), {});
      },
    };
    await operate("test-route-scratch-2", "destroy", {
      account,
      stack: async (_action, _stage, _key, endAt) => {
        if (endAt !== undefined) untilDeadline(endAt);
        throw new StackCut();
      },
      checks: async () => ({}),
      log,
      outside: exit.outside,
    }).catch(() => undefined);
    return { ms: clock.now() - started, deleted: boat.deleted, lines };
  });
}

const destroyLimit = limitMs("stage-2", "Destroy the stage and read back that nothing is left");
const probe = (state: SlowMachine["state"], listed: boolean) =>
  machine("bx_probe0001", probeName, state, listed);

test("the destroy's measured worst case fits its step, whichever way this run's machine is held", async (t) => {
  for (const [label, held] of [
    ["stopped and missing from the list", machine("bx_run00001", runName, "archived", false)],
    ["running and listed", machine("bx_run00001", runName, "running", true)],
  ] as const) {
    const { ms, deleted } = await measureDestroy([probe("running", true), held]);
    t.diagnostic(`destroy, ${label}: ${ms / 1000} s measured, limit ${destroyLimit / 1000} s`);
    assert.ok(
      ms + stepStartAllowanceMs <= destroyLimit,
      `${label}: ${(ms + stepStartAllowanceMs) / 60_000} minutes against ${destroyLimit / 60_000}`,
    );
    assert.ok(deleted.includes("bx_run00001"), `${label}: this run's machine is deleted`);
    assert.ok(!deleted.includes("bx_probe0001"), `${label}: the probe's is the final sweep's`);
  }
});

test("with only the probe's machine on record, the destroy names nothing and leaves it to the sweep", async () => {
  const { deleted, lines } = await measureDestroy([probe("running", true)]);
  assert.deepEqual(deleted, []);
  assert.ok(!lines.some((line) => line.includes("machineWhenTheDestroyReachedIt")));
  assert.ok(lines.includes(JSON.stringify({ outsideLeft: false })));
});

/** A sweep step as sweep.ts runs it, over more stuck machines than its limit can reach. */
async function measureSweep(machines: readonly SlowMachine[], recorded: readonly SlowMachine[]) {
  return withRunnerTemp(async (runnerTemp) => {
    for (const held of recorded) await recordMachine(runnerTemp, held.id, held.name);
    const clock = virtualClock();
    const boat = slowBoat(clock, machines);
    const started = clock.now();
    const clean = await sweepStep(
      sweepBoat("boat_test", boat.fetch, clock),
      runnerTemp,
      () => undefined,
      clock.now,
    );
    return { ms: clock.now() - started, clean, deleted: boat.deleted };
  });
}

const leftovers = Array.from({ length: 6 }, (_, index) =>
  machine(`bx_left000${index}`, machineName(String(60 + index), "1"), "running", true),
);

test("every sweep step's measured worst case fits its limit, however many machines are stuck", async (t) => {
  const job = [probe("archived", false), machine("bx_run00001", runName, "running", true)];
  for (const [label, limit, machines, recorded] of [
    ["the final sweep", limitMs("stage-2", sweepStepName), [...leftovers, ...job], job],
    [
      "the sweep before the deploy",
      limitMs("stage-2", "Delete any machine of this test that Boat still holds"),
      leftovers,
      [],
    ],
    ["the daily sweep", limitMs("boat-sweep", sweepStepName), leftovers, []],
  ] as const) {
    const { ms, clean, deleted } = await measureSweep(machines, recorded);
    t.diagnostic(
      `${label}: ${ms / 1000} s measured, ${deleted.length} deletes, limit ${limit / 1000} s`,
    );
    assert.ok(
      ms + stepStartAllowanceMs <= limit,
      `${label}: ${(ms + stepStartAllowanceMs) / 60_000} minutes against ${limit / 60_000}`,
    );
    assert.equal(clean, false, `${label}: the stuck machines read as left`);
    assert.ok(deleted.length > 0, `${label}: it deletes what fits before it stops`);
  }
});

test("a delete at its slowest takes no longer than the room a sweep keeps for it", async (t) => {
  const clock = virtualClock();
  const boat = slowBoat(clock, [machine("bx_run00001", runName, "running", true)]);
  const started = clock.now();
  await sweepBoat("boat_test", boat.fetch, clock)
    .remove("bx_run00001")
    .catch(() => undefined);
  const ms = clock.now() - started;
  t.diagnostic(`one delete at its slowest: ${ms / 1000} s, room ${deleteRoomMs / 1000} s`);
  assert.ok(ms <= deleteRoomMs, `${ms} ms against ${deleteRoomMs}`);
  // And it is that slow: the slow Boat drives the delete to the end of its wait and past it.
  assert.ok(ms > boatTimings.deleteMs + 2 * boatTimings.requestMs, `${ms} ms`);
});

test("the end of the run, every machine command at its own limit, fits what the run step's sum allows it", async (t) => {
  const clock = virtualClock();
  const boat = slowBoat(clock, [machine("bx_run00001", runName, "running", true)]);
  const client = boatClient({
    fetch: boat.fetch,
    token: () => "boat_test",
    now: clock.now,
    sleep: clock.sleep,
  });
  const started = clock.now();
  await endOfRun({
    machine: scratchMachine(client, "bx_run00001", {
      echoPort: 61443,
      now: clock.now,
      sleep: clock.sleep,
    }),
    authority: { remove: async () => undefined },
    log: () => undefined,
    agentWasRead: true,
  });
  const ms = clock.now() - started;
  t.diagnostic(`the end of the run: ${ms / 1000} s measured, allowed ${teardownMs / 1000} s`);
  assert.ok(ms <= teardownMs, `${ms} ms against ${teardownMs}`);
});
