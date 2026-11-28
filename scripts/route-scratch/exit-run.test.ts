import assert from "node:assert/strict";
import { test } from "node:test";
import { Redacted } from "effect";
import { setupChecks, setUpThenCheck, type SetUpMachine } from "./exit-run.ts";
import { MachineError } from "./machine/command.ts";

/** A machine whose setup can fail at one named step; it records what the run asked of it. */
function machine(failAt?: "install" | "start" | "reference") {
  const calls: string[] = [];
  const fail = (step: string) => {
    calls.push(step);
    if (failAt === step) throw new MachineError("machine_exit_failed", 1);
  };
  const fake = {
    ready: async () => fail("ready"),
    csr: async () => "csr",
    install: async () => fail("install"),
    preauthKey: async () => Redacted.make("hskey-auth-example"),
    echo: { mark: async () => fail("mark"), learn: async () => fail("learn") },
    exit: {
      start: async () => {
        fail("start");
        return { name: "scratch-exit" };
      },
      reference: async () => fail("reference"),
      remove: async () => fail("remove"),
      gone: async () => true,
    },
  } satisfies SetUpMachine;
  return { fake, calls };
}

function run(failAt?: "install" | "start" | "reference") {
  const { fake, calls } = machine(failAt);
  const lines: string[] = [];
  let removed = 0;
  let checked = 0;
  const done = setUpThenCheck({
    machine: fake,
    authority: {
      certificate: "ca",
      sign: async () => "leaf",
      remove: async () => {
        removed += 1;
      },
    },
    address: Redacted.make("192.0.2.10"),
    log: (line) => lines.push(line),
    checks: async () => {
      checked += 1;
      return { "20 of 20 routed calls arrive from the exit node": true };
    },
  });
  return { done, calls, lines, removed: () => removed, checked: () => checked };
}

test("a setup that holds runs the route checks, and every result is reported together", async () => {
  const ok = run();
  const results = await ok.done;
  assert.deepEqual(Object.keys(results), [
    ...Object.values(setupChecks),
    "20 of 20 routed calls arrive from the exit node",
  ]);
  assert.ok(Object.values(results).every(Boolean));
  assert.equal(ok.removed(), 1, "the CA's key is deleted once the certificate is signed");
  // The echo drops a request no case is marked for, so the reference case is marked first.
  assert.deepEqual(ok.calls, ["ready", "install", "start", "mark", "reference", "learn", "remove"]);
});

test("a setup step that fails reads as setup failed, runs no route check, and still removes the exit", async () => {
  for (const [failAt, failed] of [
    ["install", setupChecks.control],
    ["start", setupChecks.join],
    ["reference", setupChecks.reference],
  ] as const) {
    const broken = run(failAt);
    const results = await broken.done;
    assert.equal(results[failed], false, failAt);
    assert.equal(broken.checked(), 0, `${failAt}: no route check ran`);
    assert.ok(!Object.keys(results).some((name) => !name.startsWith("setup: ")), failAt);
    assert.equal(broken.removed(), 1, `${failAt}: the CA's key is gone`);
    assert.ok(broken.calls.includes("remove"), `${failAt}: the exit is removed`);
    assert.ok(broken.lines.every((line) => !line.includes("192.0.2") && !line.includes("hskey")));
    // The first real run says why: the machine's error code, which holds no output or address.
    assert.ok(
      broken.lines.includes(
        JSON.stringify({ check: failed, passed: false, reason: "machine_exit_failed exit 1" }),
      ),
      failAt,
    );
  }
});
