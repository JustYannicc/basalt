import assert from "node:assert/strict";
import { test } from "node:test";
import { Redacted } from "effect";
import { policyFact, setupChecks, setUpThenCheck, type SetUpMachine } from "./exit-run.ts";
import { MachineError } from "./machine/command.ts";
import type { FirewallView } from "./machine/firewall.ts";

/** The setup's own chain, as nft lists it; `extra` opens one more rule. */
const chain = (extra?: string) => [
  "type filter hook input priority filter; policy drop;",
  'iif "lo" accept',
  "ct state established,related accept",
  "tcp dport 8911 accept",
  "tcp dport { 443, 61443 } accept",
  "udp dport { 3478, 41641 } accept",
  ...(extra ? [extra] : []),
];
type Step = "install" | "start" | "reference" | "firewall" | "published";

/** A machine whose setup can fail at one named step; it records what the run asked of it. */
function machine(failAt?: Step) {
  let exitRunning = false;
  const calls: string[] = [];
  const fail = (step: string) => {
    calls.push(step);
    if (failAt === step) throw new MachineError("machine_exit_failed", 1);
  };
  const fake = {
    ready: async () => fail("ready"),
    agentPaths: async () => ({
      listening: ["any" as const],
      connections: [{ via: "wg0", source: "private" as const }],
    }),
    async firewall(): Promise<FirewallView> {
      calls.push("firewall");
      return {
        chain: chain(failAt === "firewall" ? "tcp dport 22 accept" : undefined),
        boatTunnelPort: undefined,
        // A wrong port appears only once the exit runs, so the second read is the one to refuse it.
        published: exitRunning
          ? ["41641/udp", ...(failAt === "published" ? ["8080/tcp"] : [])]
          : [],
      };
    },
    csr: async () => "csr",
    install: async () => fail("install"),
    preauthKey: async () => Redacted.make("hskey-auth-example"),
    echo: { mark: async () => fail("mark"), learn: async () => fail("learn") },
    exit: {
      start: async () => {
        fail("start");
        exitRunning = true;
        return { name: "scratch-exit" };
      },
      reference: async () => fail("reference"),
      remove: async () => fail("remove"),
      gone: async () => true,
    },
  } satisfies SetUpMachine;
  return { fake, calls };
}

function run(failAt?: Step) {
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
    echoPort: 61443,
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
  assert.ok(ok.removed() >= 1, "the CA's key is deleted once the certificate is signed");
  // The firewall is read back before the control server starts and again once the exit runs; the
  // echo drops a request no case is marked for, so the reference case is marked first.
  assert.deepEqual(ok.calls, [
    "ready",
    "firewall",
    "install",
    "start",
    "firewall",
    "mark",
    "reference",
    "learn",
    "remove",
  ]);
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
    assert.ok(broken.removed() >= 1, `${failAt}: the CA's key is gone`);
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

test("a machine whose firewall lets in anything else is refused before the control server starts", async () => {
  for (const [failAt, failed, before] of [
    ["firewall", setupChecks.firewall, "install"],
    ["published", setupChecks.published, "mark"],
  ] as const) {
    const open = run(failAt);
    const results = await open.done;
    assert.equal(results[failed], false, failAt);
    assert.equal(open.checked(), 0, `${failAt}: no route check ran`);
    assert.ok(!open.calls.includes(before), `${failAt}: stopped before ${before}`);
    assert.ok(open.removed() >= 1, `${failAt}: the CA's key is gone`);
    assert.ok(
      open.lines.includes(
        JSON.stringify({ check: failed, passed: false, reason: "machine_firewall_failed" }),
      ),
      failAt,
    );
  }
});

test("the machine's network policy is reported in Boat's own values only", () => {
  assert.deepEqual(
    policyFact({ mode: "open", inbound: "open", source: "sandbox", status: "none" }),
    {
      fact: "the machine's network policy",
      open: true,
      source: "sandbox",
      status: "none",
    },
  );
  assert.deepEqual(policyFact({ mode: "allow", allow: ["192.0.2.10"], source: "x", status: 3 }), {
    fact: "the machine's network policy",
    open: false,
    source: "unknown",
    status: "unknown",
  });
  assert.equal(policyFact(undefined).open, false);
});

test("an agent read that fails is reported as unread and fails nothing", async () => {
  const { fake } = machine();
  const lines: string[] = [];
  const results = await setUpThenCheck({
    machine: {
      ...fake,
      agentPaths: async () => {
        throw new MachineError("machine_agent_failed", 1);
      },
    },
    authority: { certificate: "ca", sign: async () => "leaf", remove: async () => undefined },
    address: Redacted.make("192.0.2.10"),
    echoPort: 61443,
    log: (line) => lines.push(line),
    checks: async () => ({ "20 of 20 routed calls arrive from the exit node": true }),
  });
  assert.ok(Object.values(results).every(Boolean));
  assert.ok(
    lines.includes(
      JSON.stringify({ fact: "the provider agent's paths", read: false, when: "at setup" }),
    ),
  );
});
