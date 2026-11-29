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
import { TeardownStopped, type ScratchAccount } from "./cloudflare.ts";
import {
  accountReadsMs,
  aroundSchedule,
  endOfRun,
  exitDestroy,
  exitStage,
  inventoryAssumption,
  inventoryOutgrown,
  teardownMs,
} from "./exit-run.ts";
import { scratchMachine } from "./machine/admin.ts";
import { recordMachine } from "./machine-ids.ts";
import { operate } from "./operate.ts";
import { operationStack, stageAccount } from "./run.ts";
import { applicationNames, machineName, stepStartAllowanceMs, workerName } from "./settings.ts";
import { REQUEST_TIMEOUT_MS } from "./stage-api.mjs";
import { StackCut } from "./stack-child.ts";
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
    // The account the run makes with the deadline exitDestroy sets: its teardown runs right up to it.
    const account = (deadline: number): ScratchAccount => ({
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
    });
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
      now: clock.now,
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

test("two machines under this run's name: the destroy deletes one and leaves the other to the final sweep", async (t) => {
  // Two creates of one name that Boat both accepted: the list shows one, the record holds the other.
  // The listed one's delete completes, so a destroy that went on to the second would reach it.
  const listed = machine("bx_run00001", runName, "running", true, { deletes: 150_000 });
  const recordedOnly = machine("bx_run00002", runName, "archived", false);
  const { ms, deleted } = await measureDestroy([probe("running", true), recordedOnly, listed]);
  t.diagnostic(
    `destroy, two machines under one name: ${ms / 1000} s measured, limit ${destroyLimit / 1000} s`,
  );
  assert.deepEqual(deleted, ["bx_run00001"], "one delete: the one the list shows");
  assert.ok(ms + stepStartAllowanceMs <= destroyLimit);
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
const population = (takesMs: Moving) => [
  machine("bx_shift001", machineName("59", "1"), "running", true, { deletes: takesMs }),
  ...Array.from({ length: 5 }, (_, index) =>
    machine(`bx_stuck00${index}`, machineName(String(70 + index), "1"), "running", true),
  ),
];
type Moving = number | "stuck";
/** Every delete duration from instant to the slowest the client allows, two seconds apart, then stuck. */
const durations: readonly Moving[] = [
  ...Array.from({ length: Math.floor(deleteRoomMs / 2_000) + 1 }, (_, index) => index * 2_000),
  "stuck",
];
const probeMachine = (deletes: Moving, id = "bx_probe0001") =>
  machine(id, `${probeName}${id === "bx_probe0001" ? "" : "-again"}`, "archived", false, {
    deletes,
  });
const runMachine = (deletes: Moving) =>
  machine("bx_run00001", runName, "running", true, { deletes });

/**
 * What the final sweep may find of this job: its two machines with the probe's time moving, both
 * stuck, both already gone, or a third recorded machine (a probe created twice) on top.
 */
const finalSweepCases = (moving: Moving) => [
  {
    held: [probeMachine(moving), runMachine("stuck")],
    recorded: [probeMachine(moving), runMachine("stuck")],
  },
  {
    held: [probeMachine("stuck"), runMachine("stuck")],
    recorded: [probeMachine("stuck"), runMachine("stuck")],
  },
  { held: [], recorded: [probeMachine(moving), runMachine(moving)] },
  {
    held: [probeMachine(moving), runMachine("stuck"), probeMachine("stuck", "bx_probe0002")],
    recorded: [probeMachine(moving), runMachine("stuck"), probeMachine("stuck", "bx_probe0002")],
  },
];

test("every sweep step's worst case, measured across every delete duration and what this job left, fits its limit", async (t) => {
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
    let runs = 0;
    for (const moving of durations)
      for (const { held, recorded } of withJob
        ? finalSweepCases(moving)
        : [{ held: [], recorded: [] }]) {
        const { ms, clean } = await measureSweep([...held, ...population(moving)], recorded);
        worst = Math.max(worst, ms);
        runs += 1;
        assert.equal(
          clean,
          false,
          `${label}, delete ${String(moving)}: the stuck machines read as left`,
        );
      }
    t.diagnostic(`${label}: ${worst / 1000} s at worst over ${runs} runs, limit ${limit / 1000} s`);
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
// A tag, its index and its platform manifest, then artifacts to one entry past the full pages; the
// registry's empty, linked last page makes the last of `tagPages`.
const artifacts = Array.from({ length: (tagPages - 2) * 5 + 1 - 3 }, (_, index) => ({
  digest: `sha256:${String(index + 1).padStart(64, "0")}`,
  type: "application/vnd.in-toto+json",
}));

type SlowAccountOptions = {
  readonly registryArtifacts?: typeof artifacts;
  readonly repositories?: readonly string[];
  /** What the registry's next link calls its cursor: the shipped registry's is `last`. */
  readonly cursorName?: string;
};

/**
 * The stage's account as the run step reads it, from fresh rows, slowed to every request's cap on
 * `clock`. `sent` holds every request that reached it.
 */
function slowAccount(
  clock: ReturnType<typeof eventClock>,
  rows: typeof accountRows,
  {
    registryArtifacts = artifacts,
    repositories = applicationNames("test-route-scratch-2"),
    cursorName = "last",
  }: SlowAccountOptions = {},
) {
  const cloudflare = fakeAccount({
    // The fake keeps its rows by reference, and a deploy adds to them.
    live: {
      applications: [...rows.applications],
      namespaces: [...rows.namespaces],
      scripts: [...rows.scripts],
    },
    tags: Object.fromEntries(repositories.map((name) => [`acct/${name}`, ["build1"]])),
    // The registry as it answered on 27-11-2026: five a page, and an empty, linked last page.
    cloudflare: { pageSize: 5, artifacts: registryArtifacts, emptyEnd: true },
  });
  const sent: URL[] = [];
  const slow = (async (url: string | URL | Request, init?: RequestInit) => {
    await clock.wait(REQUEST_TIMEOUT_MS - 1);
    sent.push(new URL(String(url)));
    const asked = new URL(String(url));
    const renamed = cursorName !== "last";
    // The fake names its cursor `last`; this registry names it `cursorName` both ways.
    const cursor = asked.searchParams.get(cursorName);
    if (renamed && cursor !== null) {
      asked.searchParams.delete(cursorName);
      asked.searchParams.set("last", cursor);
    }
    const response = await cloudflare.fetcher(renamed ? asked.href : url, init);
    const link = response.headers.get("link");
    if (renamed && link !== null)
      return new Response(response.body, {
        status: response.status,
        headers: { link: link.replace("&last=", `&${cursorName}=`) },
      });
    const page = Number(asked.searchParams.get("page") ?? "");
    if (!Number.isInteger(page) || page < 1) return response;
    // The shared fake names every list one page long; Cloudflare names the pages the list has, so
    // the inventory reads them all.
    const body = (await response.json()) as { result?: unknown[]; result_info?: object };
    const path = asked.pathname;
    const kind = path.endsWith("/containers/applications")
      ? "applications"
      : path.endsWith("/durable_objects/namespaces")
        ? "namespaces"
        : "scripts";
    const pagesOfList = Math.max(1, Math.ceil(cloudflare.live[kind]!.length / 100));
    body.result_info = { ...body.result_info, page, total_pages: pagesOfList };
    return new Response(JSON.stringify(body), {
      status: response.status,
      headers: response.headers,
    });
  }) as typeof fetch;
  return { cloudflare, slow, sent };
}

const scratchCredentials = { accountId: "acct", token: "cf_test" };

/** The assumed account with one more page of scripts than the run step was measured for. */
const grownScripts = {
  ...accountRows,
  scripts: [
    ...accountRows.scripts,
    ...Array.from({ length: 100 }, (_, index) => script(`basalt-production-more-${index}`)),
  ],
};

/**
 * The run step outside its schedule, as the run makes it: operate's run mode against the account
 * the run's own factory makes, the deploy standing in as instant (its cut is its own term), and
 * exitRun's reads of Boat around an empty schedule.
 */
async function measureReads(rows: typeof accountRows, options: SlowAccountOptions = {}) {
  const clock = eventClock();
  const { cloudflare, slow, sent } = slowAccount(clock, rows, options);
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const account = stageAccount(
    { ...scratchCredentials, fetcher: slow, now: clock.now, wait: clock.sleep },
    "test-route-scratch-2",
    "run",
    true,
    log,
  )();
  const boat = slowBoat(clock, [machine("bx_run00001", runName, "running", true)]);
  const client = boatClient({
    fetch: boat.fetch,
    token: () => "boat_test",
    now: clock.now,
    sleep: clock.sleep,
  });
  let ms = 0;
  let passed: boolean | undefined;
  await clock.run(async () => {
    const started = clock.now();
    passed = await operate("test-route-scratch-2", "run", {
      account,
      stack: async (action) => {
        if (action !== "deploy") return;
        cloudflare.live.scripts!.push(script(workerName("test-route-scratch-2")));
        for (const name of applicationNames("test-route-scratch-2"))
          cloudflare.live.applications!.push(application({ id: `app-${name}`, name }));
      },
      checks: () => aroundSchedule(client, runName, log, async () => ({})),
      log,
    }).catch(() => false);
    ms = clock.now() - started;
  });
  return { ms, passed, lines, sent };
}

/** The most pages any one tag list took in a row, from its first page on. */
const mostTagPages = (sent: readonly URL[]) => {
  const pages = new Map<string, number>();
  let most = 0;
  for (const url of sent.filter((url) => url.pathname.endsWith("/tags/list"))) {
    const later = [...url.searchParams.keys()].some((name) => name !== "n");
    const page = later ? (pages.get(url.pathname) ?? 0) + 1 : 1;
    pages.set(url.pathname, page);
    most = Math.max(most, page);
  }
  return most;
};

const refusal = (list: string) =>
  JSON.stringify({ inventory: "refused", reason: inventoryOutgrown, list });

test("the run step outside its schedule, every page and request at its cap, fits what its sum allows", async (t) => {
  const { ms, passed, lines } = await measureReads(accountRows);
  t.diagnostic(
    `the reads around the schedule: ${ms / 1000} s measured, allowed ${accountReadsMs / 1000} s`,
  );
  assert.equal(passed, true, "the run step reads the assumed account in full");
  // Each list printed its pages as it ended, and they are the pages assumed.
  const ended = lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.fact === "an inventory list's pages");
  for (const kind of ["applications", "namespaces", "scripts"])
    assert.ok(
      ended.some((line) => line.list === kind && line.pages === listPages),
      kind,
    );
  assert.ok(
    ended.some((line) => line.list === "tags" && line.pages === tagPages),
    "tags",
  );
  assert.ok(
    ms <= accountReadsMs,
    `The assumed account (${listPages} pages a list, ${tagPages} a tag list) takes ${ms / 1000} s to read, more than the ${accountReadsMs / 1000} s the run step leaves for these reads. A larger run step is a decision, bounded by the machine's lifetime; raise it only with that decision.`,
  );
});

test("the repositories the run step reads are the stage's applications'", () => {
  assert.equal(inventoryAssumption.repositories, applicationNames("test-route-scratch-2").length);
});

test("an account past what the run step was measured for is refused before the page past it, red", async () => {
  const { passed, lines, sent } = await measureReads(grownScripts);
  assert.equal(passed, false);
  assert.ok(lines.includes(refusal("scripts")));
  const scriptsPages = sent.filter((url) => url.pathname.endsWith("/workers/scripts"));
  assert.ok(scriptsPages.length > 0, "the scripts list was read");
  assert.ok(
    scriptsPages.every((url) => Number(url.searchParams.get("page")) <= listPages),
    "no page past the measurement was sent",
  );
});

// Five more artifacts than the measurement assumed make one more tag-list page.
const moreArtifacts = [
  ...artifacts,
  ...Array.from({ length: 5 }, (_, index) => ({
    digest: `sha256:${String(index + 90).padStart(64, "0")}`,
    type: "application/vnd.in-toto+json",
  })),
];

test("a repository past what the run step was measured for is refused before the tag page past it, red, whatever the registry calls its cursor", async () => {
  for (const cursorName of ["last", "token"]) {
    const { passed, lines, sent } = await measureReads(accountRows, {
      registryArtifacts: moreArtifacts,
      cursorName,
    });
    assert.equal(passed, false, cursorName);
    assert.ok(lines.includes(refusal("tags")), cursorName);
    assert.ok(
      sent.some((url) => url.searchParams.has(cursorName)),
      `${cursorName}: later pages carry it`,
    );
    assert.equal(mostTagPages(sent), tagPages, `${cursorName}: no tag page past it was sent`);
  }
});

test("a repository more than the run step was measured for is refused before its tag list is read, red", async () => {
  const older = "basalt-route-scratch-2-older";
  const { passed, lines, sent } = await measureReads(accountRows, {
    repositories: [...applicationNames("test-route-scratch-2"), older],
  });
  assert.equal(passed, false);
  assert.ok(lines.includes(refusal("repositories")));
  // Whichever order the catalog names them in, no third repository's tag list was asked for.
  const read = new Set(
    sent.filter((url) => url.pathname.endsWith("/tags/list")).map((url) => url.pathname),
  );
  assert.equal(read.size, inventoryAssumption.repositories);
});

test("the run's account: the run step reads behind the guard; a destroy reads it all, inside the deadline it was given", async () => {
  const read = async (mode: "run" | "destroy", deadlineIn?: number) => {
    const clock = eventClock();
    const { slow, sent } = slowAccount(clock, grownScripts);
    const lines: string[] = [];
    const outcome = await clock.run(() =>
      stageAccount(
        { ...scratchCredentials, fetcher: slow, now: clock.now, wait: clock.sleep },
        "test-route-scratch-2",
        mode,
        true,
        (line) => lines.push(line),
      )(deadlineIn === undefined ? undefined : clock.now() + deadlineIn)
        .inventory()
        .then(
          () => "read",
          (error: unknown) => (error instanceof Error ? error.message : "failed"),
        ),
    );
    return { outcome, lines, sent };
  };
  const run = await read("run");
  assert.notEqual(run.outcome, "read");
  assert.ok(run.lines.includes(refusal("scripts")));
  // A grown account never stops a teardown: the destroy's inventory has no guard.
  const destroy = await read("destroy", 3_600_000);
  assert.equal(destroy.outcome, "read");
  assert.ok(!destroy.lines.some((line) => line.includes('"inventory"')));
  // The deadline reaches the account: with none of it left, nothing is sent.
  const spent = await read("destroy", 0);
  assert.notEqual(spent.outcome, "read");
  assert.equal(spent.sent.length, 0);
});
