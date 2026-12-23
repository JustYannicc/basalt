import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { requestedLane } from "./ci/lane.ts";
import { checkNames } from "./ci/retry-history.ts";
import { runInNewContext } from "node:vm";

const { parse } = createRequire(new URL("./architecture/package.json", import.meta.url))("yaml");
const workflow = parse(
  readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
);
const selection = workflow.jobs.select.steps.find((step: { id?: string }) => step.id === "jobs");
const lane = selection.env.FULL_SUITE;
const repository = "fixture/repository";
const fullLabels = ["ci:full", "release-update"];
const labelSets = Array.from({ length: 1 << fullLabels.length }, (_, mask) =>
  fullLabels.filter((_, bit) => mask & (1 << bit)),
);

const pullRequest = (action: string, labels: string[], branch: string, fork = false) => ({
  repository,
  event_name: "pull_request",
  head_ref: branch,
  event: {
    action,
    pull_request: {
      head: { repo: { full_name: fork ? "fork/repository" : repository } },
      labels: labels.map((name) => ({ name })),
    },
  },
});
const push = (branch: string) => ({
  repository,
  event_name: "push",
  ref: `refs/heads/${branch}`,
  head_ref: "",
  run_id: "4242",
  event: {},
});

// GitHub compares strings case-insensitively, reads missing properties as null and has no
// backslash escapes; exact-case, populated fixtures keep JavaScript's reading of this subset
// identical. Numbers, null, `<`, `===`, `?:`, backslashes, keyword operators and calls other than
// startsWith and contains fail here instead of being evaluated differently.
const supported =
  /^(?:\s|'[^'\\]*'|(?:startsWith|contains)\(|(?!(?:delete|in|instanceof|new|null|this|typeof|void)\b)[A-Za-z_]\w*(?:\.(?:[A-Za-z_]\w*|\*))*(?!\s*[\w.(])|[!=]=|!(?!=)|&&|\|\||[(,]|\)(?!\s*\())*$/;
const evaluate = (expression: string, context: Record<string, unknown>): unknown => {
  const source = expression.replace(/^\$\{\{\s*|\s*\}\}$/g, "");
  assert.match(source, supported);
  return runInNewContext(
    source.replaceAll(".labels.*.name", ".labels.map((label) => label.name)"),
    {
      ...context,
      startsWith: (value: string, prefix: string) => value.startsWith(prefix),
      contains: (values: string[], value: string) => values.includes(value),
    },
  );
};
const fullSuite = (github: object) => {
  const full = evaluate(lane, { github });
  // The select step's shell compares the rendered value with the literal `true`.
  assert.equal(typeof full, "boolean");
  return full;
};
// The lane select's step runs: the full suite, else fast.
const laneOf = (github: object) => (fullSuite(github) ? "full" : "fast");
const checkName = (github: object) =>
  evaluate(workflow.jobs.check.name, {
    needs: {
      select: {
        outputs: { reused: "false", full_suite: String(fullSuite(github)), lane: laneOf(github) },
      },
    },
  });
const concurrencyGroup = (github: object) =>
  evaluate(/\$\{\{((?:(?!\$\{\{).)*)\}\}$/.exec(workflow.concurrency.group)![1]!, { github });

test("a batch push with an open PR selects one full Check, named check", () => {
  // A paths, ignore or negated branch filter would let some batch pushes start no Check at all.
  assert.deepEqual(workflow.on.push, { branches: ["main", "batch/**"] });
  const batchPush = push("batch/proof");
  assert.equal(checkName(batchPush), "check");
  for (const action of workflow.on.pull_request.types)
    for (const labels of labelSets) {
      const pr = pullRequest(action, labels, "batch/proof");
      assert.deepEqual(
        [batchPush, pr].filter(fullSuite).map((run) => run.event_name),
        ["push"],
        `${action} [${labels}]`,
      );
      assert.equal(checkName(pr), "check (fast-only)");
    }
});

test("Checks without a batch push for the same head keep their lanes", () => {
  assert.equal(fullSuite(push("main")), true);
  for (const action of workflow.on.pull_request.types)
    for (const labels of labelSets) {
      const name = `${action} [${labels}]`;
      assert.equal(fullSuite(pullRequest(action, labels, "batch/proof", true)), true, name);
      for (const fork of [false, true])
        assert.equal(
          fullSuite(pullRequest(action, labels, "feature/proof", fork)),
          labels.length > 0,
          name,
        );
    }
});

test("each event selects its lane, concurrency group, selection command and aggregate name", () => {
  const scratch = mkdtempSync(join(tmpdir(), "basalt-ci-lane-"));
  // A stand-in node records the commands the select step runs instead of running them.
  writeFileSync(join(scratch, "node"), '#!/bin/sh\necho "$*" >> "$LOG"\n');
  chmodSync(join(scratch, "node"), 0o755);
  const commands = (github: object) => {
    const log = join(scratch, "log");
    writeFileSync(log, "");
    execFileSync("bash", ["-e", "-c", selection.run], {
      env: {
        ...process.env,
        PATH: scratch + ":" + process.env.PATH,
        LOG: log,
        FULL_SUITE: String(fullSuite(github)),
      },
    });
    return readFileSync(log, "utf8").trim().split("\n");
  };
  const cases = [
    ["same-repository pull request", pullRequest("synchronize", [], "feature/proof"), "fast"],
    ["labelled ci:full", pullRequest("labeled", ["ci:full"], "feature/proof"), "full"],
    [
      "labelled release-update",
      pullRequest("labeled", ["release-update"], "feature/proof"),
      "full",
    ],
    ["fork pull request", pullRequest("synchronize", [], "feature/proof", true), "fast"],
    ["push to main", push("main"), "full"],
    ["push to a batch branch", push("batch/proof"), "full"],
  ] as const;
  try {
    for (const [name, github, expected] of cases) {
      assert.equal(laneOf(github), expected, name);
      assert.deepEqual(
        commands(github),
        ["scripts/ci/select-jobs.ts" + { full: " --all", fast: " --fast" }[expected]],
        name,
      );
      assert.equal(checkName(github), { full: "check", fast: "check (fast-only)" }[expected], name);
      // Pushes keep a group per run; a pull request's full runs never share the lane runs' group.
      assert.equal(
        concurrencyGroup(github),
        github.event_name === "push" ? "4242" : expected === "full" ? "pr-full" : "pr",
        name,
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  assert.equal(
    workflow.concurrency["cancel-in-progress"],
    "${{ github.event_name == 'pull_request' }}",
  );
  // A same-repository batch pull request stays fast: its branch push runs the full suite.
  assert.equal(laneOf(pullRequest("synchronize", [], "batch/proof")), "fast");
});

test("a job that can write to Actions runs main's scripts for a pull request", () => {
  const writers = Object.entries<{
    permissions?: string | Record<string, string>;
    steps: { uses?: string; with?: { ref?: string } }[];
  }>(workflow.jobs).filter(([, job]) => JSON.stringify(job.permissions ?? {}).includes("write"));
  // A job that names no permissions gets the workflow's.
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(writers.map(([id]) => id).sort(), ["box-watch", "cancel-superseded"]);
  for (const [id, job] of writers) {
    const checkouts = job.steps.filter((step) => step.uses?.startsWith("actions/checkout@"));
    assert.equal(checkouts.length, 1, id);
    assert.equal(job.steps[0], checkouts[0], id);
    // A cache a pull request's job wrote could replace main's files, so these jobs restore none.
    assert.doesNotMatch(JSON.stringify(job.steps), /actions\/cache|\.\/\.github\/actions\//, id);
    assert.match(
      checkouts[0]!.with?.ref ?? "",
      /^(?:main|\$\{\{ github\.event_name == 'pull_request' && 'main' \|\| github\.sha \}\})$/,
      id,
    );
  }
  // It cancels by the same lane select chose.
  const cancel = workflow.jobs["cancel-superseded"];
  assert.equal(cancel.steps.at(-1).run, "node scripts/ci/cancel-superseded.ts");
  assert.equal(cancel.steps.at(-1).env.FULL_SUITE, lane);
});

test("every pull request event lands in the concurrency group of its own lane", () => {
  // The group repeats the full-suite condition; a drift would put a full run in the lane's group.
  for (const action of workflow.on.pull_request.types)
    for (const labels of labelSets)
      for (const branch of ["feature/proof", "batch/proof"])
        for (const fork of [false, true]) {
          const github = pullRequest(action, labels, branch, fork);
          assert.equal(
            concurrencyGroup(github),
            fullSuite(github) ? "pr-full" : "pr",
            `${action} [${labels}] ${branch} ${fork}`,
          );
          assert.ok((checkNames as readonly string[]).includes(String(checkName(github))));
        }
  for (const name of checkNames) assert.ok(workflow.jobs.check.name.includes(`'${name}'`), name);
});

test("a pull request runs the fast lane unless labelled for the full suite, from here or a fork", () => {
  // Every pull request merges through a batch, whose push runs the full Check; ci:full is how one
  // that merges alone gets its full Check, and release-update keeps its full run.
  for (const action of workflow.on.pull_request.types)
    for (const labels of labelSets)
      for (const fork of [false, true]) {
        const github = pullRequest(action, labels, "feature/proof", fork);
        const name = `${action} [${labels}] fork=${fork}`;
        assert.equal(laneOf(github), labels.length > 0 ? "full" : "fast", name);
        assert.equal(checkName(github), labels.length > 0 ? "check" : "check (fast-only)", name);
      }
  // No step asks for the affected lane, and select never runs its selection.
  const steps = [
    selection,
    ...["fast", "fast-units"].map((job) =>
      workflow.jobs[job].steps.find((step: { id?: string }) => step.id === "lane"),
    ),
  ];
  for (const step of steps) assert.equal(step.env.AFFECTED_LANE, undefined);
  assert.doesNotMatch(selection.run, /select-jobs\.ts\s*$/m);
});

test("the jobs that start with the Check request the lane select's step chooses, for every event", () => {
  const steps = ["fast", "fast-units"].map((job) =>
    workflow.jobs[job].steps.find((step: { id?: string }) => step.id === "lane"),
  );
  const requested = (step: { env: Record<string, string> }, github: object) =>
    requestedLane({ FULL_SUITE: String(evaluate(step.env.FULL_SUITE!, { github })) });
  const events: object[] = [push("main"), push("batch/proof")];
  for (const action of workflow.on.pull_request.types)
    for (const labels of labelSets)
      for (const branch of ["feature/proof", "batch/proof"])
        for (const fork of [false, true]) events.push(pullRequest(action, labels, branch, fork));
  for (const github of events)
    for (const step of steps) assert.equal(requested(step, github), laneOf(github));
});
