/**
 * The exit-node run's workflow, held to the Boat contract: the token reaches only the steps that
 * call Boat, only the jobs that name the route-scratch environment can read it, every run ends in
 * a destroy and a sweep whatever happened before, and every limit is `exitRunLimits`, with its
 * arithmetic held here.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { Redacted } from "effect";
import { maxLifetimeSeconds } from "./boat.ts";
import { worstCaseMs } from "./checks.ts";
import { exitSchedule } from "./exit-checks.ts";
import { accountReadsMs, settleMs, setupSchedule, teardownMs } from "./exit-run.ts";
import { exitRunLimits, stepStartAllowanceMs } from "./settings.ts";
import { simulatedStage } from "./test/simulated-stage.ts";

const { parse } = createRequire(new URL("../architecture/package.json", import.meta.url))("yaml");

type Step = {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  "timeout-minutes"?: number;
};
type Job = {
  if?: string;
  environment?: { name?: string; deployment?: boolean };
  env?: Record<string, string>;
  "timeout-minutes"?: number;
  steps?: Step[];
};
const text = readFileSync(
  new URL("../../.github/workflows/route-scratch.yml", import.meta.url),
  "utf8",
);
const workflow: { jobs: Record<string, Job> } = parse(text);
const exit = workflow.jobs["stage-2"]!;
const steps = exit.steps ?? [];
const boatToken = "${{ secrets.BOAT_API_TOKEN }}";

test("only the exit-node job and the scheduled sweep name the route-scratch environment", () => {
  const named = Object.entries(workflow.jobs).filter(([, job]) => job.environment !== undefined);
  assert.deepEqual(named.map(([name]) => name).sort(), ["boat-sweep", "stage-2"]);
  for (const [, job] of named)
    assert.deepEqual(job.environment, { name: "route-scratch", deployment: false });
  for (const [name, job] of Object.entries(workflow.jobs))
    if (!job.environment) assert.ok(!JSON.stringify(job).includes("BOAT_API_TOKEN"), name);
});

test("the Boat token reaches only the sweeps, the probe, the run and the destroy, in that order", () => {
  assert.equal(exit.env?.BOAT_API_TOKEN, undefined, "never a job-wide value");
  assert.deepEqual(
    steps.filter((step) => step.env?.BOAT_API_TOKEN === boatToken).map((step) => step.run),
    [
      "node scripts/route-scratch/sweep.ts",
      "node scripts/route-scratch/probe.ts",
      "node scripts/route-scratch/run.ts",
      "node scripts/route-scratch/run.ts",
      "node scripts/route-scratch/sweep.ts",
    ],
  );
  assert.equal([...text.matchAll(/secrets\.BOAT_API_TOKEN/gu)].length, 6, "five here, one sweep");
  assert.deepEqual(
    steps
      .filter((step) => JSON.stringify(step.env ?? {}).includes("secrets.CLOUDFLARE_"))
      .map((step) => step.run),
    ["node scripts/route-scratch/run.ts", "node scripts/route-scratch/run.ts"],
  );
});

test("the destroy and the final sweep run whatever happened before them", () => {
  const [destroy, sweep] = steps.slice(-2);
  assert.equal(destroy?.if, "always() && needs.gate.result == 'success'");
  assert.equal(destroy?.env?.ROUTE_SCRATCH_MODE, "destroy");
  assert.equal(sweep?.if, "always() && needs.gate.result == 'success'");
  assert.equal(sweep?.run, "node scripts/route-scratch/sweep.ts");
});

test("every limit is exitRunLimits: the run step holds its worst case, and Boat's cap outlasts the machine's steps", () => {
  const minutes = (step?: Step) => step?.["timeout-minutes"] ?? Number.POSITIVE_INFINITY;
  const named = (name: string) => steps.find((step) => step.name === name);
  const run = named("Deploy, then run the checks or read back the deployment");
  const [destroy, sweep] = steps.slice(-2);
  assert.equal(minutes(run), exitRunLimits.runStep);
  assert.equal(minutes(destroy), exitRunLimits.destroy);
  assert.equal(minutes(sweep), exitRunLimits.sweep);
  assert.equal(
    minutes(named("Delete any machine of this test that Boat still holds")),
    exitRunLimits.sweep,
  );
  assert.equal(exit["timeout-minutes"], exitRunLimits.job);
  const daily = workflow.jobs["boat-sweep"]!;
  assert.equal(daily["timeout-minutes"], exitRunLimits.dailyJob);
  assert.equal(minutes(daily.steps?.at(-1)), exitRunLimits.sweep);
  assert.equal(maxLifetimeSeconds, exitRunLimits.lifetime * 60);

  // The run step: stage 2's deploy cut at its limit, every check at its deadline, the settle, the
  // exit's removal, and the reads no deadline holds. The worst case is the sum, never a timer of
  // the run's own.
  const stage = simulatedStage();
  const setup = setupSchedule({
    machine: stage.machine,
    authority: { certificate: "ca", sign: async () => "leaf", remove: async () => undefined },
    address: Redacted.make("192.0.2.10"),
    echoPort: 61443,
    log: () => undefined,
    capped: async () => true,
  });
  const worst =
    exitRunLimits.deploy * 60_000 +
    worstCaseMs([...setup, ...exitSchedule(stage.deps, [])]) +
    settleMs +
    teardownMs +
    accountReadsMs +
    stepStartAllowanceMs;
  assert.ok(worst <= exitRunLimits.runStep * 60_000, `${worst / 60_000} minutes`);

  // The machine is created inside the run step and has to run only until that step ends; Boat
  // stops it at the cap whatever the job does. The destroy and the sweep delete it running or
  // stopped, so they may run past the cap.
  assert.ok(exitRunLimits.runStep < exitRunLimits.lifetime);
  // The most a Boat trial allows, so the run doesn't depend on the plan.
  assert.ok(exitRunLimits.lifetime <= 120);
  // What the destroy and the sweeps take is measured, not summed: worst-case.test.ts.
  // Every step has a limit of its own, and each job's is above all its steps' together, so a job
  // never cuts a step that is inside its own limit.
  for (const [name, job] of [
    ["stage-2", exit],
    ["boat-sweep", daily],
  ] as const) {
    for (const step of job.steps ?? [])
      assert.ok(Number.isFinite(minutes(step)), `${name}: ${step.name ?? step.uses} has a limit`);
    const together = (job.steps ?? []).reduce((sum, step) => sum + minutes(step), 0);
    const limit = job["timeout-minutes"] ?? 0;
    assert.ok(together < limit, `${name}: ${together} minutes of steps against ${limit}`);
  }
});

test("nothing of the run is cached or uploaded", () => {
  assert.doesNotMatch(text, /actions\/cache|upload-artifact|set -x/u);
});
