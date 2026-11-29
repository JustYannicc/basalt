import assert from "node:assert/strict";
import { test } from "node:test";
import { Redacted } from "effect";
import { nothingButExit, passTable, percentile, runExitChecks } from "./exit-checks.ts";
import { setupChecks, setUpThenCheck } from "./exit-run.ts";
import { simulatedStage, type SimulatedOptions } from "./test/simulated-stage.ts";

/** The machine's setup, then the checks, as `exitRun` runs them, against a simulated stage. */
async function runStage(options: SimulatedOptions = {}, deadline?: number) {
  const stage = simulatedStage(options);
  let reported: Record<string, boolean> = {};
  const results = await setUpThenCheck({
    machine: stage.machine,
    authority: { certificate: "ca", sign: async () => "leaf", remove: async () => undefined },
    address: Redacted.make("192.0.2.10"),
    echoPort: 61443,
    log: stage.deps.log,
    checks: async () => {
      const run = await runExitChecks({
        ...stage.deps,
        ...(deadline === undefined ? {} : { deadline }),
      });
      reported = run.reported;
      return run.results;
    },
  });
  return { results, reported, lines: stage.lines };
}

const failedRows = (results: Record<string, boolean>) =>
  Object.entries(results)
    .filter(([, passed]) => !passed)
    .map(([name]) => name);

test("a route that holds passes every row and step, and the log carries pass, fail, counts and timings only", async () => {
  const { results, reported, lines } = await runStage();
  assert.deepEqual(failedRows(results), []);
  for (const row of [...Object.values(setupChecks), ...Object.values(passTable)])
    assert.equal(results[row], true, row);
  assert.deepEqual(failedRows(reported), []);
  assert.ok(Object.keys(reported).length >= 5);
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
    assert.deepEqual(failedRows(results), [row], leak);
  }
});

test("a request that lands after the deleted case was first read fails it at the closing read", async () => {
  const { results, lines } = await runStage({ lateLeak: "deleted" });
  assert.deepEqual(failedRows(results), [passTable.deleted]);
  assert.ok(
    lines.includes(
      JSON.stringify({ check: passTable.deleted, passed: false, reason: "a late request" }),
    ),
  );
});

test("a late request after an earlier stop case still turns the run red", async () => {
  // It lands under whatever case is current when it arrives: a stop case either way.
  const { results } = await runStage({ lateLeak: "frozen" });
  const failed = failedRows(results);
  assert.equal(failed.length, 1);
  assert.ok(
    [passTable.frozen, passTable.stopped].some((row) => row === failed[0]),
    failed[0],
  );
});

test("a stop case whose route reads active but carries nothing fails, rather than passing on silence", async () => {
  const { results } = await runStage({ blackholeIn: "frozen" });
  assert.deepEqual(failedRows(results), [passTable.frozen]);
});

test("a stop case on a route that carries nothing fails, rather than passing on silence", async () => {
  // After the relay case the exit never comes back: the deleted case has no route to race.
  const { results } = await runStage({ deadAfterRelay: true });
  assert.equal(results[passTable.deleted], false);
  assert.equal(results[passTable.frozen], true);
});

test("without a direct path the relay step reads failed, and the pass table still decides alone", async () => {
  const { results, reported } = await runStage({ noDirect: true });
  assert.deepEqual(failedRows(results), []);
  assert.deepEqual(failedRows(reported), [
    "8. relay forced: the path goes from direct to relay, and calls still arrive from the exit",
  ]);
});

test("a scanner calling a path the run never uses is a stray and fails nothing", async () => {
  const { results } = await runStage({ scannerIn: "routed-20" });
  assert.equal(results[passTable.routed], true);
});

test("past the run's deadline the run stops, and every row reads failed with the reason", async () => {
  const { results, lines } = await runStage({}, -1);
  for (const row of Object.values(passTable)) assert.equal(results[row], false, row);
  assert.ok(
    lines.includes(
      JSON.stringify({ check: passTable.answers, passed: false, reason: "run deadline reached" }),
    ),
  );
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
