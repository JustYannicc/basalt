/**
 * Each step's worst case, measured: the step's own code and the real Boat client run on a virtual
 * clock against Boat at its slowest (`test/slow-boat.ts`), and the time that took, with the step's
 * start allowance, has to fit the limit the workflow gives that step. A wait the code gains moves
 * the number by itself. The run step's test adds parts each measured here or held by a deadline the
 * code enforces; no part of any step is a count by hand.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { boatClient, boatTimings, deleteRoomMs } from "./boat.ts";
import { scratchAccount, TeardownStopped, type ScratchAccount } from "./cloudflare.ts";
import {
  accountReadsMs,
  endOfRun,
  exitDestroy,
  exitStage,
  inventoryAssumption,
  pageCounter,
  teardownMs,
} from "./exit-run.ts";
import { scratchMachine } from "./machine/admin.ts";
import { recordMachine } from "./machine-ids.ts";
import { operationStack } from "./run.ts";
import { applicationNames, machineName, stepStartAllowanceMs } from "./settings.ts";
import { REQUEST_TIMEOUT_MS } from "./stage-api.mjs";
import { StackCut, teardownBudgetMs } from "./stack-child.ts";
import { sweepBoat, sweepStep } from "./sweep.ts";
import { slowBoat, eventClock, virtualClock, type SlowMachine } from "./test/slow-boat.ts";
import { application, fakeAccount, namespace, script } from "./test/stage-account.mjs";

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
const machine = (
  id: string,
  name: string,
  state: SlowMachine["state"],
  listed: boolean,
  how: Pick<SlowMachine, "deletes" | "listedOnce"> = {},
): SlowMachine => ({ id, name, state, listed, ...how });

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
    const untilDeadline = (at: number) => clock.wait(Math.max(0, at - clock.now()));
    // The account the run makes when the destroy starts: its teardown runs right up to its deadline.
    const account = (): ScratchAccount => {
      const deadline = clock.now() + teardownBudgetMs;
      return {
        deadline,
        inventory: async () => {
          throw new Error("no inventory in a destroy");
        },
        origin: async () => {
          throw new Error("no origin in a destroy");
        },
        destroy: async () => {
          await untilDeadline(deadline);
          throw new TeardownStopped(new Error("stopped at its deadline"), {});
        },
      };
    };
    const started = clock.now();
    // The destroy branch the run calls, with the stack the run hands it.
    await exitDestroy({
      exit,
      account,
      stack: operationStack(async (_action, _stage, _key, endAt) => {
        if (endAt !== undefined) await untilDeadline(endAt);
        throw new StackCut();
      }, true),
      log,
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
    [
      "listed, and read as gone once after its delete",
      machine("bx_run00001", runName, "running", true, { deletes: "flicker" }),
    ],
  ] as const) {
    const { ms, deleted } = await measureDestroy([probe("running", true), held]);
    assert.ok(
      deleted.filter((id) => id === "bx_run00001").length <= 1,
      `${label}: one machine is deleted once`,
    );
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

/** A sweep step as sweep.ts runs it. */
async function measureSweep(machines: readonly SlowMachine[], recorded: readonly SlowMachine[]) {
  return withRunnerTemp(async (runnerTemp) => {
    for (const held of recorded) await recordMachine(runnerTemp, held.id, held.name);
    const clock = virtualClock();
    const boat = slowBoat(clock, machines);
    const lines: string[] = [];
    const started = clock.now();
    const clean = await sweepStep(
      sweepBoat("boat_test", boat.fetch, clock),
      runnerTemp,
      (line) => lines.push(line),
      clock.now,
    );
    return { ms: clock.now() - started, clean, deleted: boat.deleted, lines };
  });
}

/**
 * One machine whose delete takes `takesMs`, then machines whose deletes stay stuck at the slowest:
 * as that first delete's time moves across the range, the stuck delete after it starts ever nearer
 * the sweep's edge, so the range finds the latest one can start and the longest the step can take.
 */
const population = (takesMs: number) => [
  machine("bx_shift001", machineName("59", "1"), "running", true, { deletes: takesMs }),
  ...Array.from({ length: 5 }, (_, index) =>
    machine(`bx_stuck00${index}`, machineName(String(70 + index), "1"), "running", true),
  ),
];
/** Every delete duration from instant to the slowest the client allows, two seconds apart. */
const durations = Array.from(
  { length: Math.floor(deleteRoomMs / 2_000) + 1 },
  (_, index) => index * 2_000,
);

test("every sweep step's worst case, measured across every delete duration, fits its limit", async (t) => {
  for (const [label, limit, withJob] of [
    ["the final sweep", limitMs("stage-2", sweepStepName), true],
    [
      "the sweep before the deploy",
      limitMs("stage-2", "Delete any machine of this test that Boat still holds"),
      false,
    ],
    ["the daily sweep", limitMs("boat-sweep", sweepStepName), false],
  ] as const) {
    let worst = 0;
    for (const takesMs of durations) {
      // This job's own machines go first, by id: the probe's is the one whose time moves.
      const job = withJob
        ? [
            machine("bx_probe0001", probeName, "archived", false, { deletes: takesMs }),
            machine("bx_run00001", runName, "running", true),
          ]
        : [];
      const { ms, clean } = await measureSweep([...job, ...population(takesMs)], job);
      worst = Math.max(worst, ms);
      assert.equal(
        clean,
        false,
        `${label}, deletes of ${takesMs} ms: the stuck machines read as left`,
      );
    }
    t.diagnostic(
      `${label}: ${worst / 1000} s at worst over ${durations.length} delete durations, limit ${limit / 1000} s`,
    );
    assert.ok(
      worst + stepStartAllowanceMs <= limit,
      `${label}: ${(worst + stepStartAllowanceMs) / 60_000} minutes against ${limit / 60_000}`,
    );
  }
});

test("machines the sweep had no time for, then missing from the list, still read as left", async () => {
  const hidden = Array.from({ length: 8 }, (_, index) =>
    // Each delete it does start succeeds: only the ones it had no time for are left.
    machine(`bx_hide000${index}`, machineName(String(80 + index), "1"), "running", true, {
      listedOnce: true,
      deletes: 0,
    }),
  );
  const { clean, lines } = await measureSweep(hidden, []);
  assert.equal(clean, false);
  assert.equal(JSON.parse(lines.at(-1)!).left, "one or more");
});

test("a label list longer than one page fails loudly, and the sweep reads red", async () => {
  // More than a page of this test's machines means machines nobody removed: each is billed until
  // its lifetime cap stops it. The daily sweep and then a person look at a red sweep.
  const crowd = Array.from({ length: 201 }, (_, index) =>
    machine(
      `bx_crowd${String(index).padStart(3, "0")}`,
      machineName(String(1000 + index), "1"),
      "archived",
      true,
      {
        deletes: 0,
      },
    ),
  );
  const { clean, lines } = await measureSweep(crowd, []);
  assert.equal(clean, false);
  assert.ok(lines.includes(JSON.stringify({ boatSweep: "failed", reason: "boat_list_too_long" })));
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

/**
 * The account as `inventoryAssumption` has it. Each inventory lists every application, Durable
 * Object namespace and Worker script in the account, 100 a page, so its pages follow the whole
 * account: two pages each (here 150 rows), about twice what production and every stage plausibly
 * hold. Each of this stage's image repositories holds this run's image, its tag, index and platform
 * manifest and the artifacts the registry adds: two tag-list pages at the five a page Cloudflare's
 * registry answers (here six entries). The run prints the pages each list took.
 */
const { listPages, tagPages } = inventoryAssumption;
const rowsPerList = (listPages - 1) * 100 + 50;
const accountRows = {
  applications: Array.from({ length: rowsPerList }, (_, index) =>
    application({ id: `app-${index}`, name: `basalt-production-app-${index}` }),
  ),
  namespaces: Array.from({ length: rowsPerList }, (_, index) =>
    namespace({
      id: `ns-${index}`,
      className: `Object${index}`,
      script: "basalt-production-worker",
    }),
  ),
  scripts: Array.from({ length: rowsPerList }, (_, index) =>
    script(`basalt-production-worker-${index}`),
  ),
};
// A tag, its index and its platform manifest, then artifacts to one entry past the pages before the
// last.
const artifacts = Array.from({ length: (tagPages - 1) * 5 + 1 - 3 }, (_, index) => ({
  digest: `sha256:${String(index + 1).padStart(64, "0")}`,
  type: "application/vnd.in-toto+json",
}));

test("the reads around the run step's schedule, every page and request at its cap, fit what the run step's sum allows them", async (t) => {
  const clock = eventClock();
  const cloudflare = fakeAccount({
    live: accountRows,
    tags: Object.fromEntries(
      applicationNames("test-route-scratch-2").map((name) => [`acct/${name}`, ["build1"]]),
    ),
    cloudflare: { pageSize: 5, artifacts },
  });
  const slow = (async (url: string | URL | Request, init?: RequestInit) => {
    await clock.wait(REQUEST_TIMEOUT_MS - 1);
    const response = await cloudflare.fetcher(url, init);
    const page = Number(new URL(String(url)).searchParams.get("page") ?? "");
    if (!Number.isInteger(page) || page < 1) return response;
    // The shared fake names every list one page long; Cloudflare names the pages the list has, so
    // the inventory reads them all.
    const body = (await response.json()) as { result_info?: object };
    body.result_info = { ...body.result_info, page, total_pages: listPages };
    return new Response(JSON.stringify(body), {
      status: response.status,
      headers: response.headers,
    });
  }) as typeof fetch;
  // The run's own page counter sits where the run puts it, between the account and its fetch.
  const pages = pageCounter(slow);
  const fetcher = pages.fetcher;
  const account = scratchAccount(
    { accountId: "acct", token: "cf_test", fetcher, now: clock.now, wait: clock.sleep },
    "test-route-scratch-2",
  );
  const boat = slowBoat(clock, [machine("bx_run00001", runName, "running", true)]);
  const client = boatClient({
    fetch: boat.fetch,
    token: () => "boat_test",
    now: clock.now,
    sleep: clock.sleep,
  });
  // In the order operate and exitRun make them: the inventory before the deploy and after it, the
  // stage's origin, then Boat's find, network policy and, after the checks, the stop time again.
  const ms = await clock.run(async () => {
    const started = clock.now();
    await account.inventory();
    await account.inventory();
    await account.origin();
    const found = await client.findByName(runName);
    assert.ok(found);
    await client.networkPolicy(found.sandboxId);
    await client.read(found.sandboxId);
    return clock.now() - started;
  });
  t.diagnostic(
    `the reads around the schedule: ${ms / 1000} s measured, allowed ${accountReadsMs / 1000} s`,
  );
  t.diagnostic(pages.line());
  // The population is what this number grows with: the pages it read are the pages it assumed.
  const read = JSON.parse(pages.line()) as Record<string, number>;
  for (const kind of ["applications", "namespaces", "scripts"])
    assert.equal(read[kind], listPages, `${kind}: the assumed account was read`);
  assert.equal(read.tags, tagPages, "tags: the assumed repositories were read");
  assert.ok(
    ms <= accountReadsMs,
    `The assumed account (${listPages} pages a list, ${tagPages} a tag list) takes ${ms / 1000} s to read, more than the ${accountReadsMs / 1000} s the run step leaves for these reads. A larger run step is a decision, bounded by the machine's lifetime; raise it only with that decision.`,
  );
});
