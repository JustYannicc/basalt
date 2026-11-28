import assert from "node:assert/strict";
import { test } from "node:test";
import { BoatError } from "./boat.ts";
import { openPolicy, probe, type ProbeBoat } from "./probe.ts";

const name = "basalt-route-scratch-123-1-probe";

/** A Boat that answers as the docs say, with knobs for the ways the real one could differ. */
function scriptedBoat(
  options: { network?: unknown; stdout?: string; listedAfterDelete?: boolean } = {},
) {
  let held = false;
  const calls: string[] = [];
  const boat = {
    async create() {
      calls.push("create");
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
  return { boat, calls };
}

test("the probe creates, checks, runs one command, deletes and reads back, printing steps only", async () => {
  const { boat, calls } = scriptedBoat();
  const lines: string[] = [];
  await probe(boat, name, (line) => lines.push(line));
  assert.deepEqual(calls, ["create", "network", "find", "exec", "remove", "find"]);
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
