import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordedMachines, recordMachine } from "./machine-ids.ts";
import { BoatError } from "./boat.ts";
import { sweepAndReadBack } from "./sweep.ts";

test("each created machine's id is kept on the runner once, and nothing else is read back as one", async () => {
  const runnerTemp = await mkdtemp(join(tmpdir(), "route-scratch-ids-"));
  try {
    assert.deepEqual(await recordedMachines(runnerTemp), []);
    await recordMachine(runnerTemp, "bx_run00001", "basalt-route-scratch-7-1");
    await recordMachine(runnerTemp, "bx_probe0001", "basalt-route-scratch-7-1-probe");
    await recordMachine(runnerTemp, "bx_run00001", "basalt-route-scratch-7-1");
    await writeFile(join(runnerTemp, "route-scratch-boat-machines"), "../etc x\n \nbx_a b c\n", {
      flag: "a",
    });
    assert.deepEqual(await recordedMachines(runnerTemp), [
      { id: "bx_run00001", name: "basalt-route-scratch-7-1" },
      { id: "bx_probe0001", name: "basalt-route-scratch-7-1-probe" },
    ]);
    await assert.rejects(recordMachine(runnerTemp, "bx/../x", "basalt-route-scratch-7-1"));
    await assert.rejects(
      recordMachine(runnerTemp, "zz_123", "basalt-route-scratch-7-1"),
      "only Boat's own id shape is kept",
    );
    await assert.rejects(recordMachine(runnerTemp, "bx_run00003", "Bad Name"));
    // Without a runner folder the id can't be kept: that fails, so the create deletes the machine.
    await assert.rejects(recordMachine(undefined, "bx_run00002", "basalt-route-scratch-7-1"));
    assert.deepEqual(await recordedMachines(undefined), []);
  } finally {
    await rm(runnerTemp, { recursive: true, force: true });
  }
});

/** A Boat whose label list skips stopped machines, the case its docs leave open. */
function boatThatHides(held: Map<string, "running" | "archived">, stuck = new Set<string>()) {
  return {
    sweep: async () => 0,
    remaining: async () => [...held.values()].filter((state) => state === "running").length,
    ownMachine: async (id: string) => (held.has(id) ? { state: held.get(id) } : undefined),
    remove: async (id: string) => {
      if (!stuck.has(id)) held.delete(id);
    },
  };
}

test("the sweep deletes a stopped machine the label list skips, and says none only when every id reads not found", async () => {
  const lines: string[] = [];
  const held = new Map<string, "running" | "archived">([["bx_run00001", "archived"]]);
  assert.equal(
    await sweepAndReadBack(boatThatHides(held), ["bx_run00001", "bx_gone0001"], (line) =>
      lines.push(line),
    ),
    true,
  );
  assert.equal(held.size, 0, "the stopped machine was deleted by id");
  assert.equal(JSON.parse(lines[0]!).machines, 1);
  assert.equal(JSON.parse(lines[1]!).left, "none");

  const stuck: string[] = [];
  const kept = new Map<string, "running" | "archived">([["bx_run00001", "archived"]]);
  assert.equal(
    await sweepAndReadBack(boatThatHides(kept, new Set(["bx_run00001"])), ["bx_run00001"], (line) =>
      stuck.push(line),
    ),
    false,
  );
  assert.equal(JSON.parse(stuck[1]!).left, "one or more");
  for (const line of [...lines, ...stuck]) assert.doesNotMatch(line, /bx_/u, "no id prints");
});

test("a failed label sweep still deletes and reads every recorded id, and the run reads red", async () => {
  const lines: string[] = [];
  const held = new Map<string, "running" | "archived">([["bx_run00001", "archived"]]);
  const boat = {
    ...boatThatHides(held),
    sweep: async () => {
      throw new Error("boat_sweep_incomplete");
    },
  };
  assert.equal(await sweepAndReadBack(boat, ["bx_run00001"], (line) => lines.push(line)), false);
  assert.equal(held.size, 0, "the recorded machine was deleted anyway");
  assert.ok(lines.includes(JSON.stringify({ boatSweep: "failed", reason: "unexpected_error" })));
  assert.equal(JSON.parse(lines.at(-1)!).left, "one or more");
});

test("the daily sweep, with no ids, claims the label list only", async () => {
  const lines: string[] = [];
  await sweepAndReadBack(boatThatHides(new Map()), [], (line) => lines.push(line));
  assert.equal(JSON.parse(lines[1]!).lookedFor, "Boat machines carrying this test's label");
});

test("one id that fails doesn't stop the others, and every failure prints its code", async () => {
  const lines: string[] = [];
  const held = new Map<string, "running" | "archived">([["bx_run00001", "archived"]]);
  const boat = {
    ...boatThatHides(held),
    ownMachine: async (id: string) => {
      if (id === "bx_foreign01") throw new Error("not ours");
      return held.has(id) ? { state: held.get(id) } : undefined;
    },
  };
  assert.equal(
    await sweepAndReadBack(boat, ["bx_foreign01", "bx_run00001"], (line) => lines.push(line)),
    false,
  );
  assert.equal(held.size, 0, "the id after the refused one was still deleted");
  assert.ok(lines.includes(JSON.stringify({ boatSweep: "failed", reason: "unexpected_error" })));
  assert.equal(JSON.parse(lines.at(-1)!).left, "one or more");
});

test("a Boat failure prints its own code, and a failed count still reads every id back", async () => {
  const lines: string[] = [];
  const held = new Map<string, "running" | "archived">([["bx_run00001", "archived"]]);
  const reads: string[] = [];
  const boat = {
    ...boatThatHides(held),
    remaining: async () => {
      throw new BoatError("boat_request_failed", 503, "unavailable");
    },
    ownMachine: async (id: string) => {
      reads.push(id);
      return held.has(id) ? { state: held.get(id) } : undefined;
    },
    remove: async (id: string) => {
      held.delete(id);
    },
  };
  assert.equal(await sweepAndReadBack(boat, ["bx_run00001"], (line) => lines.push(line)), false);
  assert.ok(
    lines.includes(
      JSON.stringify({ boatSweep: "failed", reason: "boat_request_failed 503 unavailable" }),
    ),
  );
  assert.deepEqual(
    reads,
    ["bx_run00001", "bx_run00001"],
    "the id is read back after the failed count",
  );
});
