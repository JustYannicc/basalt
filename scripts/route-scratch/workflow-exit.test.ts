/**
 * The exit-node run's workflow, held to the Boat contract: the token reaches only the steps that
 * call Boat, only the jobs that name the route-scratch environment can read it, every run ends in
 * a destroy and a sweep whatever happened before, and the machine's whole life stays inside its
 * budget, ten minutes under Boat's 90.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { maxLifetimeSeconds } from "./boat.ts";
import { machineMinutes, runBudgetMinutes } from "./settings.ts";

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

test("the machine lives at most 80 minutes: the run stops itself, then the destroy and sweep end", () => {
  const run = steps.find(
    (step) => step.name === "Deploy, then run the checks or read back the deployment",
  );
  const [destroy, sweep] = steps.slice(-2);
  const minutes = (step?: Step) => step?.["timeout-minutes"] ?? Number.POSITIVE_INFINITY;
  assert.ok(runBudgetMinutes < minutes(run), "the run stops itself before its step limit kills it");
  assert.ok(minutes(run) + minutes(destroy) + minutes(sweep) <= machineMinutes);
  assert.ok(machineMinutes <= maxLifetimeSeconds / 60 - 10);
  // A probe machine whose delete failed lives until the final sweep, inside the same budget.
  const probe = steps.find((step) => step.run === "node scripts/route-scratch/probe.ts");
  assert.ok(minutes(probe) + minutes(run) + minutes(destroy) + minutes(sweep) <= machineMinutes);
  for (const step of steps.filter((step) => /^(node|npm) /u.test(step.run ?? "")))
    assert.ok(step["timeout-minutes"] !== undefined, step.name ?? step.run ?? "a step");
});

test("nothing of the run is cached or uploaded", () => {
  assert.doesNotMatch(text, /actions\/cache|upload-artifact|set -x/u);
});
