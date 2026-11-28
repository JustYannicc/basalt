/**
 * The scratch workflow's limits hold the run's own budget, and every job that reads a secret is
 * confined to main by its own first step as well as by its condition.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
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
