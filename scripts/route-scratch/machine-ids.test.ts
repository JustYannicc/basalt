import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordedMachines, recordMachine } from "./machine-ids.ts";
import { sweepAndReadBack } from "./sweep.ts";

test("each created machine's id is kept on the runner once, and nothing else is read back as one", async () => {
  const runnerTemp = await mkdtemp(join(tmpdir(), "route-scratch-ids-"));
  try {
    assert.deepEqual(await recordedMachines(runnerTemp), []);
    await recordMachine(runnerTemp, "bx_run00001");
    await recordMachine(runnerTemp, "bx_probe0001");
    await recordMachine(runnerTemp, "bx_run00001");
    await writeFile(join(runnerTemp, "route-scratch-boat-machines"), "../etc\n \n", { flag: "a" });
    assert.deepEqual(await recordedMachines(runnerTemp), ["bx_run00001", "bx_probe0001"]);
    await assert.rejects(recordMachine(runnerTemp, "bx/../x"));
    // Without a runner folder (a local run) nothing is kept and nothing is read.
    await recordMachine(undefined, "bx_run00002");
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
    read: async (id: string) => (held.has(id) ? { state: held.get(id) } : undefined),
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
