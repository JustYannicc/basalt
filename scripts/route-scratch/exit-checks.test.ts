import assert from "node:assert/strict";
import { test } from "node:test";
import { Redacted } from "effect";
import { runSchedule, type CheckOutcome } from "./checks.ts";
import {
  exitSchedule,
  inTurn,
  moves,
  nothingButExit,
  passTable,
  percentile,
  reports,
} from "./exit-checks.ts";
import { setupChecks, setUpThenCheck } from "./exit-run.ts";
import { simulatedStage, type SimulatedOptions } from "./test/simulated-stage.ts";

/** The machine's setup, then the checks, as `exitRun` runs them, against a simulated stage. */
async function runStage(options: SimulatedOptions = {}) {
  const stage = simulatedStage(options);
  const results = await setUpThenCheck(
    {
      machine: stage.machine,
      authority: { certificate: "ca", sign: async () => "leaf", remove: async () => undefined },
      address: Redacted.make("192.0.2.10"),
      echoPort: 61443,
      log: stage.deps.log,
      capped: async () => true,
    },
    (needs) => exitSchedule(stage.deps, needs),
  );
  const printed = (kind: string) =>
    Object.fromEntries(
      stage.lines
        .map((line) => JSON.parse(line) as Record<string, string>)
        .filter((line) => kind in line && "result" in line)
        .map((line) => [line[kind], line.result as CheckOutcome]),
    );
  return { results, reported: printed("report"), steps: printed("step"), lines: stage.lines };
}

const notPassed = (results: Record<string, CheckOutcome>) =>
  Object.entries(results)
    .filter(([, result]) => result !== "passed")
    .map(([name]) => name);

test("a route that holds passes every row, report and step, and the log carries closed words, counts and timings only", async () => {
  const { results, reported, steps, lines } = await runStage();
  assert.deepEqual(Object.keys(results).sort(), [
    ...[...Object.values(setupChecks), ...Object.values(passTable)].sort(),
  ]);
  assert.deepEqual(notPassed(results), []);
  assert.deepEqual(Object.keys(reported).sort(), Object.values(reports).sort());
  assert.deepEqual(notPassed(reported), []);
  assert.deepEqual(Object.keys(steps).sort(), Object.values(moves).sort());
  assert.deepEqual(notPassed(steps), []);
  for (const line of lines) {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    assert.ok(
      ["check", "report", "measure", "fact", "residual", "step", "exitNodeOnMachine"].some(
        (key) => key in parsed,
      ),
      line,
    );
    assert.doesNotMatch(line, /login\.example|tailnet\.invalid|hskey|\d+\.\d+\.\d+\.\d+/u);
  }
  assert.ok(
    lines.some((line) => line.includes('"residual":"bare handshakes","case":"all stop cases"')),
  );
});

test("one request from the gateway while a fault is in force fails exactly that stop case", async () => {
  for (const [leak, row] of [
    ["frozen", passTable.frozen],
    ["stopped", passTable.stopped],
    ["revoked", passTable.revoked],
    ["deleted", passTable.deleted],
  ] as const) {
    const { results } = await runStage({ leak });
    assert.deepEqual(notPassed(results), [row], leak);
  }
});

test("a request that lands after the deleted case was first read fails the closing read", async () => {
  const { results } = await runStage({ lateLeak: "deleted" });
  assert.deepEqual(notPassed(results), [passTable.closing]);
});

test("a late request after an earlier stop case still turns the run red", async () => {
  // It lands under whatever case is current when it arrives: a stop case, or the closing read's.
  const { results } = await runStage({ lateLeak: "frozen" });
  const failed = notPassed(results);
  assert.equal(failed.length, 1);
  assert.ok(
    [passTable.stopped, passTable.closing].some((row) => row === failed[0]),
    failed[0],
  );
});

test("a stop case whose route reads active but carries nothing fails, rather than passing on silence", async () => {
  const { results } = await runStage({ blackholeIn: "frozen" });
  assert.deepEqual(notPassed(results), [passTable.frozen]);
});

test("a stop case on a route that carries nothing fails, rather than passing on silence", async () => {
  // After the relay case the exit never comes back: the deleted case has no route to race.
  const { results } = await runStage({ deadAfterRelay: true });
  assert.equal(results[passTable.deleted], "failed");
  assert.equal(results[passTable.frozen], "passed");
});

test("without a direct path the relay report reads not run, and the pass table still decides alone", async () => {
  const { results, reported, steps } = await runStage({ noDirect: true });
  assert.deepEqual(notPassed(results), []);
  assert.equal(steps[moves.path], "failed");
  assert.deepEqual(notPassed(reported), [reports.relay]);
  assert.equal(reported[reports.relay], "not run");
});

test("a failed move prints its own line, and every row behind it reads not run, not failed", async () => {
  const { results, steps, lines } = await runStage({ thawFails: true });
  assert.ok(lines.includes(JSON.stringify({ step: moves.thawFrozen, result: "failed" })));
  assert.equal(results[passTable.stopped], "not run");
  // Each move needs the one before it, so the chain behind the failed thaw reads not run too.
  assert.equal(steps[moves.restartStopped], "not run");
  assert.equal(results[passTable.revoked], "not run");
  assert.equal(results[passTable.back], "not run");
  assert.ok(
    lines.includes(JSON.stringify({ check: passTable.stopped, result: "not run" })),
    "the verdict row says why it is red",
  );
});

test("whichever move fails, every verdict row behind it reads not run, never failed", async () => {
  for (const [knob, failed] of [
    ["restartFails", moves.restartStopped],
    ["approveFails", moves.approveRoutes],
  ] as const) {
    const { results, steps } = await runStage({ [knob]: true });
    assert.equal(steps[failed], "failed", knob);
    const red = Object.entries(results).filter(([, result]) => result !== "passed");
    assert.ok(red.length > 0, knob);
    assert.deepEqual(
      red.filter(([, result]) => result !== "not run"),
      [],
      `${knob}: a row behind the failed move read red on its own`,
    );
    assert.equal(results[passTable.fallback], "not run", knob);
    assert.equal(steps[moves.thawFallback], "not run", `${knob}: the thaw behind it too`);
  }
});

test("a scanner calling a path the run never uses is a stray and fails nothing", async () => {
  const { results } = await runStage({ scannerIn: "routed-20" });
  assert.equal(results[passTable.routed], "passed");
});

test("checks that take turns in one step start in order, and a turn past its deadline lets the next go", async () => {
  const order: string[] = [];
  const results = await runSchedule(
    [
      inTurn(Promise.resolve(), 0, [
        {
          name: "first",
          deadlineMs: 30,
          work: (signal) =>
            new Promise((resolve) =>
              signal.addEventListener("abort", () => resolve(order.push("first ended") > 0)),
            ),
        },
        { name: "second", deadlineMs: 200, work: async () => order.push("second") > 0 },
      ]),
    ],
    () => undefined,
  );
  assert.deepEqual(results, { first: "timed out", second: "passed" });
  assert.deepEqual(order, ["first ended", "second"]);
});

test("the stop-case verdict and the percentiles", () => {
  const zero = { exit: 0, gateway: 0, other: 0 };
  const verdict = (requests: typeof zero, strays = zero) => ({
    case: "c",
    requests,
    handshakes: { ...zero, other: 2 },
    strays,
    classesKnown: [],
  });
  assert.equal(nothingButExit(verdict({ ...zero, exit: 3 })), true);
  assert.equal(nothingButExit(verdict({ ...zero, other: 1 })), false);
  assert.equal(nothingButExit(verdict({ ...zero, exit: 3 }, { ...zero, other: 4 })), true);
  assert.equal(nothingButExit(verdict({ ...zero, exit: 3 }, { ...zero, gateway: 1 })), false);
  assert.equal(percentile([5, 1, 4, 2, 3], 50), 3);
  assert.equal(percentile([5, 1, 4, 2, 3], 95), 5);
  assert.ok(Number.isNaN(percentile([], 50)));
});
