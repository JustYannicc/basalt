import assert from "node:assert/strict";
import { test } from "node:test";
import { Redacted } from "effect";
import type { Check } from "./checks.ts";
import { BoatError, maxLifetimeSeconds } from "./boat.ts";
import {
  cutDeploy,
  exitStage,
  lifetimeCapped,
  machineState,
  stopMoved,
  policyFact,
  setupChecks,
  setUpThenCheck,
  type SetUpMachine,
} from "./exit-run.ts";
import { operationStack } from "./run.ts";
import { StackCut } from "./stack-child.ts";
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

const routeRow = "20 of 20 routed calls arrive from the exit node";

function run(
  failAt?: Step,
  route?: (needs: readonly string[]) => Check[],
  capped: () => Promise<boolean> = async () => true,
) {
  const { fake, calls } = machine(failAt);
  const lines: string[] = [];
  let removed = 0;
  let checked = 0;
  const done = setUpThenCheck(
    {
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
      capped,
    },
    route ??
      ((needs) => [
        {
          name: routeRow,
          deadlineMs: 1_000,
          needs,
          work: async () => {
            checked += 1;
            return true;
          },
        },
      ]),
  );
  return { done, calls, lines, removed: () => removed, checked: () => checked };
}

test("a setup that holds runs the route checks, and every result is reported together", async () => {
  const ok = run();
  const results = await ok.done;
  assert.deepEqual(Object.keys(results), [...Object.values(setupChecks), routeRow]);
  assert.ok(Object.values(results).every((result) => result === "passed"));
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
    assert.equal(results[failed], "failed", failAt);
    assert.equal(broken.checked(), 0, `${failAt}: no route check ran`);
    assert.equal(results[routeRow], "not run", failAt);
    assert.ok(broken.removed() >= 1, `${failAt}: the CA's key is gone`);
    assert.ok(broken.calls.includes("remove"), `${failAt}: the exit is removed`);
    assert.ok(broken.lines.every((line) => !line.includes("192.0.2") && !line.includes("hskey")));
    // The first real run says why: the machine's error code, which holds no output or address.
    assert.ok(
      broken.lines.includes(
        JSON.stringify({ check: failed, reason: "machine_exit_failed exit 1" }),
      ),
      failAt,
    );
    assert.ok(broken.lines.includes(JSON.stringify({ check: failed, result: "failed" })), failAt);
  }
});

test("a machine whose firewall lets in anything else is refused before the control server starts", async () => {
  for (const [failAt, failed, before] of [
    ["firewall", setupChecks.firewall, "install"],
    ["published", setupChecks.published, "mark"],
  ] as const) {
    const open = run(failAt);
    const results = await open.done;
    assert.equal(results[failed], "failed", failAt);
    assert.equal(open.checked(), 0, `${failAt}: no route check ran`);
    assert.ok(!open.calls.includes(before), `${failAt}: stopped before ${before}`);
    assert.ok(open.removed() >= 1, `${failAt}: the CA's key is gone`);
    assert.ok(
      open.lines.includes(JSON.stringify({ check: failed, reason: "machine_firewall_failed" })),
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
  const results = await setUpThenCheck(
    {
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
      capped: async () => true,
    },
    (needs) => [{ name: routeRow, deadlineMs: 1_000, needs, work: async () => true }],
  );
  assert.ok(Object.values(results).every((result) => result === "passed"));
  assert.ok(
    lines.includes(
      JSON.stringify({ fact: "the provider agent's paths", read: false, when: "at setup" }),
    ),
  );
});

test("a check past its deadline reads timed out, and the exit is removed only once its work ended", async () => {
  const slow = run(undefined, (needs) => [
    {
      name: routeRow,
      deadlineMs: 30,
      needs,
      // A machine command ignores the signal and ends on its own a little later.
      work: async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        slow.calls.push("the slow command ended");
        return true;
      },
    },
  ]);
  const results = await slow.done;
  assert.equal(results[routeRow], "timed out");
  assert.ok(slow.lines.includes(JSON.stringify({ check: routeRow, result: "timed out" })));
  const ended = slow.calls.indexOf("the slow command ended");
  assert.ok(ended >= 0 && ended < slow.calls.lastIndexOf("remove"), slow.calls.join(", "));
});

test("a machine Boat doesn't hold to the run's lifetime fails the setup before any check reaches it", async () => {
  const uncapped = run(undefined, undefined, async () => false);
  const results = await uncapped.done;
  assert.equal(results[setupChecks.capped], "failed");
  assert.equal(results[setupChecks.firewall], "not run");
  assert.equal(results[routeRow], "not run");
  assert.ok(!uncapped.calls.includes("ready"), "the machine is never asked anything");
  assert.ok(uncapped.calls.includes("remove"), "the exit's removal still runs");
  assert.ok(
    uncapped.lines.includes(
      JSON.stringify({ check: setupChecks.capped, reason: "route_scratch_lifetime_refused" }),
    ),
  );
});

test("the cap holds only as Boat's record of the full lifetime from creation, ending no later than that from now", () => {
  const now = Date.parse("2026-11-29T09:00:00Z");
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
  const full = maxLifetimeSeconds;
  const lifetime = full / 60;
  // Created 26 minutes ago, stopping a lifetime after that.
  const created = at(-26);
  const record = (archiveAfter: unknown, ttlSeconds: unknown = full) => ({
    ttlSeconds,
    createdAt: created,
    archiveAfter,
  });
  assert.equal(lifetimeCapped(record(at(lifetime - 26)), now), true);
  // Moved forward by Boat's own agent working: still at most a lifetime from now.
  assert.equal(lifetimeCapped(record(at(lifetime - 5)), now), true);
  // A fair-use cut that kept the requested ttlSeconds, a shorter ttlSeconds, auto-stop off,
  // already past, beyond a lifetime from now, unreadable times, or no record.
  assert.equal(lifetimeCapped(record(at(34)), now), false);
  assert.equal(lifetimeCapped(record(at(lifetime - 26), full - 600), now), false);
  assert.equal(lifetimeCapped(record(null, null), now), false);
  assert.equal(lifetimeCapped(record(at(-1)), now), false);
  assert.equal(lifetimeCapped(record(at(lifetime + 1)), now), false);
  assert.equal(lifetimeCapped(record("soon"), now), false);
  assert.equal(lifetimeCapped({ ttlSeconds: full, archiveAfter: at(lifetime - 26) }, now), false);
  assert.equal(lifetimeCapped(undefined, now), false);
});

test("stage 2's deploy is cut at its own limit and reads as the deploy's; a destroy passes through", async () => {
  const calls: Array<{ action: string; endAt?: number }> = [];
  const stack = cutDeploy(
    async (action, _stage, _key, endAt) => {
      calls.push({ action, ...(endAt === undefined ? {} : { endAt }) });
      if (action === "deploy") throw new StackCut();
    },
    () => 1_000,
  );
  await assert.rejects(
    stack("deploy", "test-route-scratch-2", "key"),
    (error: Error) =>
      !(error instanceof StackCut) &&
      error.message === "The scratch stack's deploy ran past its limit and was ended",
  );
  await stack("destroy", "test-route-scratch-2", "key", 5_000);
  await stack("destroy", "test-route-scratch-2", "key");
  assert.deepEqual(calls, [
    { action: "deploy", endAt: 1_000 + 30 * 60_000 },
    { action: "destroy", endAt: 5_000 },
    { action: "destroy" },
  ]);
});

test("the destroy step's Boat client can't send a command, and reads the machine's state in two words", async () => {
  assert.equal(machineState("archived"), "stopped");
  assert.equal(machineState("archiving"), "stopped");
  assert.equal(machineState("error"), "stopped");
  assert.equal(machineState("running"), "running");
  assert.equal(machineState("ready"), "running");
  assert.equal(machineState(undefined), undefined);
  const sent: string[] = [];
  const boatAnswers = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
    return new Response(JSON.stringify({ sandboxes: [], pageInfo: { hasMore: false } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  const exit = await exitStage(
    "test-route-scratch-2",
    "destroy",
    {
      BOAT_API_TOKEN: "boat_test",
      RUNNER_TEMP: "unused",
      GITHUB_RUN_ID: "7",
      GITHUB_RUN_ATTEMPT: "1",
    },
    boatAnswers,
  );
  assert.ok(exit && exit.prepared === undefined);
  await assert.rejects(
    exit.boat.exec("bx_abc", "true", { timeoutSeconds: 30 }),
    (error: Error) => error instanceof BoatError && error.code === "boat_destroy_refused",
  );
  assert.equal(await exit.outside.remains(), false);
  const lines: string[] = [];
  // Boat holds no machine of this run: nothing to name, so nothing is printed.
  await exit.reachedByDestroy((line) => lines.push(line));
  assert.deepEqual(lines, []);
  assert.ok(sent.length > 0 && sent.every((line) => line === "GET /api/v1/sandboxes"), sent.join());
});

test("only stage 2's deploy goes through the cut; stage 1's stack is passed through unchanged", async () => {
  const seen: Array<number | undefined> = [];
  const stack = async (
    _action: "deploy" | "destroy",
    _stage: string,
    _key: string,
    endAt?: number,
  ) => {
    seen.push(endAt);
  };
  await operationStack(stack, false)("deploy", "test-route-scratch-1", "key");
  await operationStack(stack, true)("deploy", "test-route-scratch-2", "key");
  assert.equal(seen[0], undefined, "stage 1's deploy keeps its own bound");
  assert.ok(
    typeof seen[1] === "number" && seen[1] > Date.now() + 29 * 60_000,
    "stage 2's deploy is cut",
  );
  assert.equal(operationStack(stack, false), stack);
});

test("whether Boat moved the stop time reads true, false or unread, never a guess", () => {
  assert.equal(stopMoved("2026-11-29T11:00:00Z", "2026-11-29T11:00:05Z"), false);
  assert.equal(stopMoved("2026-11-29T11:00:00Z", "2026-11-29T11:30:00Z"), true);
  assert.equal(stopMoved("2026-11-29T11:00:00Z", "soon"), "unread");
  assert.equal(stopMoved(undefined, "2026-11-29T11:00:00Z"), "unread");
});
