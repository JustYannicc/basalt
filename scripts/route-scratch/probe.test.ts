import assert from "node:assert/strict";
import { test } from "node:test";
import { BoatError } from "./boat.ts";
import { openPolicy, probe, type ProbeBoat } from "./probe.ts";

const name = "basalt-route-scratch-123-1-probe";

/** A Boat that answers as the docs say, with knobs for the ways the real one could differ. */
function scriptedBoat(
  options: {
    network?: unknown;
    stdout?: string;
    listedAfterDelete?: boolean;
    createRefused?: BoatError;
  } = {},
) {
  let held = false;
  const calls: string[] = [];
  const created: Array<{ readonly ttlSeconds?: number }> = [];
  const boat = {
    async create(input: { readonly ttlSeconds?: number }) {
      calls.push("create");
      created.push(input);
      if (options.createRefused) throw options.createRefused;
      held = true;
      return { sandboxId: "bx_probe1", address: "192.0.2.10" };
    },
    async networkPolicy() {
      calls.push("network");
      return "network" in options ? options.network : { mode: "open", allow: [], status: "none" };
    },
    async findByName() {
      calls.push("find");
      return held || options.listedAfterDelete
        ? { sandboxId: "bx_probe1", address: "192.0.2.10" }
        : undefined;
    },
    async exec() {
      calls.push("exec");
      return { exitCode: 0, stdout: options.stdout ?? "route-scratch-probe\n", stderr: "" };
    },
    async remove() {
      calls.push("remove");
      held = false;
    },
  } satisfies ProbeBoat;
  return { boat, calls, created };
}

test("the probe creates, checks, runs one command, deletes and reads back, printing steps only", async () => {
  const { boat, calls, created } = scriptedBoat();
  const lines: string[] = [];
  await probe(boat, name, (line) => lines.push(line));
  assert.deepEqual(calls, ["create", "network", "find", "exec", "remove", "find"]);
  // A probe machine whose delete failed is stopped by Boat ten minutes after its creation.
  assert.deepEqual(
    created.map((input) => input.ttlSeconds),
    [600],
  );
  assert.ok(lines.every((line) => JSON.parse(line).passed === true));
  assert.ok(lines.every((line) => !line.includes("192.0.2") && !line.includes("bx_")));
});

test("a default network policy that isn't open both ways stops the run, and the machine is still deleted", async () => {
  for (const network of [
    { mode: "open", inbound: "boat-only" },
    { mode: "deny", inbound: "open" },
    undefined,
  ]) {
    const { boat, calls } = scriptedBoat({ network });
    await assert.rejects(
      probe(boat, name, () => undefined),
      (error: Error) =>
        error instanceof BoatError && error.code === "boat_network_policy_unexpected",
    );
    assert.equal(calls.at(-1), "remove");
  }
});

test("a command that answers wrong, or a machine still listed after its delete, stops the run", async () => {
  const wrong = scriptedBoat({ stdout: "something else\n" });
  await assert.rejects(
    probe(wrong.boat, name, () => undefined),
    /boat_response_invalid/u,
  );
  assert.ok(wrong.calls.includes("remove"));
  const listed = scriptedBoat({ listedAfterDelete: true });
  await assert.rejects(
    probe(listed.boat, name, () => undefined),
    /boat_response_invalid/u,
  );
});

test("only an open-both-ways policy counts as open", () => {
  assert.equal(openPolicy({ mode: "open", inbound: "open", allow: [] }), true);
  assert.equal(openPolicy({ mode: "open", allow: [], status: "none" }), true, "both sides open");
  // Boat's docs don't say what a missing inbound means; only status "none" vouches for it.
  assert.equal(openPolicy({ mode: "open", allow: [] }), false);
  assert.equal(openPolicy({ mode: "open", allow: [], status: "enforced" }), false);
  assert.equal(openPolicy({ mode: "open", inbound: "boat-only" }), false);
  assert.equal(openPolicy({ inbound: "open" }), false);
  assert.equal(openPolicy(null), false);
});

test("a key that may not set the run's policy, or a host that can't enforce it, stops the run at the create", async () => {
  for (const [status, code] of [
    [403, "api_key_action_forbidden"],
    [403, "network_policy_managed"],
    [409, "network_policy_unsupported"],
  ] as const) {
    const { boat, calls } = scriptedBoat({
      createRefused: new BoatError("boat_request_failed", status, code),
    });
    await assert.rejects(
      probe(boat, name, () => undefined),
      (error: Error) =>
        error instanceof BoatError &&
        error.code === "boat_network_policy_refused" &&
        error.boatCode === code,
    );
    assert.deepEqual(calls, ["create"], code);
  }
  // Any other refusal keeps its own code.
  const other = scriptedBoat({ createRefused: new BoatError("boat_request_failed", 500) });
  await assert.rejects(
    probe(other.boat, name, () => undefined),
    /^BoatError: boat_request_failed 500$/u,
  );
});
