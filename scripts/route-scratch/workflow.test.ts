/**
 * The scratch workflow's limits hold the run's own budget, and every job that reads a secret is
 * confined to main by its own first step as well as by its condition.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { defaultIdleMs, stageSchedule, worstCaseMs } from "./checks.ts";
import { teardownBudgetMs } from "./stack-child.ts";
import { REQUEST_TIMEOUT_MS } from "./stage-api.mjs";

const { parse } = createRequire(new URL("../architecture/package.json", import.meta.url))("yaml");

type Step = { run?: string; env?: Record<string, string>; "timeout-minutes"?: number };
type Job = { if?: string; "timeout-minutes"?: number; steps?: Step[] };
const workflow: { jobs: Record<string, Job> } = parse(
  readFileSync(new URL("../../.github/workflows/route-scratch.yml", import.meta.url), "utf8"),
);

test("the destroy's budget and one request after it fit inside each destroy step's limit", () => {
  const destroys = Object.values(workflow.jobs).flatMap((job) =>
    (job.steps ?? []).filter((step) => step.env?.ROUTE_SCRATCH_MODE === "destroy"),
  );
  // One per stage job.
  assert.equal(destroys.length, 2);
  for (const destroy of destroys) {
    const limit = destroy["timeout-minutes"];
    assert.ok(limit !== undefined, "the destroy step has a limit of its own");
    assert.ok(
      teardownBudgetMs + REQUEST_TIMEOUT_MS <= limit * 60_000,
      `${teardownBudgetMs + REQUEST_TIMEOUT_MS} ms past ${limit} minutes`,
    );
  }
});

// The nearest measured deploy: a scale-test stage with containers on ubuntu-latest took 2 min 8 s
// (run 41466781924). The scratch stack is smaller; 3 min is its bad case.
const deployBadCaseMs = 3 * 60_000;
// Room for the inventory reads, the verdict line and node's own start.
const stepMarginMs = 3 * 60_000;

test("every check's deadline and the deploy's bad case fit inside the run step's limit", () => {
  const runs = Object.values(workflow.jobs).flatMap((job) =>
    (job.steps ?? []).filter((step) => step.run?.trim() === "node scripts/route-scratch/run.ts"),
  );
  const run = runs.find((step) => step.env?.ROUTE_SCRATCH_MODE === undefined);
  const limit = run?.["timeout-minutes"];
  assert.ok(limit !== undefined, "the run step has a limit of its own");
  // The workflow never sets the idle time, so the run always waits the default.
  assert.ok(!JSON.stringify(workflow).includes("ROUTE_SCRATCH_IDLE_MS"));
  const schedule = stageSchedule({
    origin: "https://basalt-route-scratch-1-pool.example.workers.dev",
    key: "k".repeat(64),
    idleMs: defaultIdleMs,
  });
  for (const check of schedule.flat())
    assert.ok(check.deadlineMs > 0 && Number.isFinite(check.deadlineMs), check.name);
  const worst = worstCaseMs(schedule) + deployBadCaseMs;
  assert.ok(
    worst <= limit * 60_000 - stepMarginMs,
    `${Math.round(worst / 1000)} s against ${limit} min less ${stepMarginMs / 60_000} min`,
  );
});

test("each job's step limits leave room inside the job's own limit", () => {
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const steps = (job.steps ?? []).reduce((sum, step) => sum + (step["timeout-minutes"] ?? 0), 0);
    assert.ok(job["timeout-minutes"] !== undefined, name);
    assert.ok(steps < job["timeout-minutes"], `${name}: ${steps} of ${job["timeout-minutes"]}`);
  }
});

/** Main is one of the condition's top-level conjuncts, and no `||` can route around it. */
const namesMain = (condition = "") =>
  !condition.includes("||") &&
  condition
    .split("&&")
    .map((term) => term.trim())
    .includes("github.ref == 'refs/heads/main'");

test("every job names main in its condition", () => {
  for (const [name, job] of Object.entries(workflow.jobs)) assert.ok(namesMain(job.if), name);
});

test("every job that reads a secret names main in its condition and refuses any other ref first", () => {
  const holders = Object.entries(workflow.jobs).filter(([, job]) =>
    JSON.stringify(job).includes("secrets."),
  );
  assert.ok(holders.length > 0);
  for (const [name, job] of holders) {
    assert.ok(namesMain(job.if), name);
    assert.equal(job.steps?.[0]?.run?.trim(), 'test "$GITHUB_REF" = refs/heads/main', name);
  }
});
