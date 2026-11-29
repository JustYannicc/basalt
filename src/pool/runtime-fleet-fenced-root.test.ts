import assert from "node:assert/strict";
import { test } from "node:test";
import { poolRuntimeFleetFixture } from "../../scripts/pool-tests/pool-runtime-fleet-fixture.ts";
import type { ControllerCode } from "./runtime-slots/contract.ts";
import { recoveryPassMs } from "./runtime-slots/forced-restart-timing.ts";
import { slotSelectionKey } from "./runtime-slots/storage.ts";

const code: ControllerCode = { candidate: "c".repeat(40), workerInput: "d".repeat(64) };

// #1551: a fence brakes the root, not its siblings. The fenced root's recovery pass waits for the
// unfence that arms it again; the fleet's cells keep their own deadlines through the fence.
test("a fenced root arms no recovery pass, and the fleet cells keep their own wake-up", async (context) => {
  const now = 1_800_000_000_000;
  context.mock.timers.enable({ apis: ["Date"], now });
  const f = await poolRuntimeFleetFixture(code);
  const scheduled: number[] = [];
  const fleet = f.worker(code, async (at) => {
    scheduled.push(at);
  });
  await fleet.configure("enable", f.configuration);
  // A ready cell whose idle bound ends half a second from now, before the fleet's cadence.
  const cell = f.launch();
  await f.storage.put("runtime-fleet-v1:resources", [
    {
      target: cell,
      identity: { ...cell, bootId: "fixture-boot" },
      phase: "ready",
      active: 0,
      lastUsedAt: now - f.configuration.idleMilliseconds + 500,
    },
  ]);
  const selection = (await f.storage.get(slotSelectionKey)) as {
    active: Record<string, unknown>;
  };
  await f.storage.put(slotSelectionKey, {
    ...selection,
    active: { ...selection.active, fenced: true },
  });
  scheduled.length = 0;
  await fleet.reschedule();
  assert.deepEqual(scheduled, [now + 500]);
  // Unfenced, the same pass arms the root's recovery beside the cell's deadline.
  await f.storage.put(slotSelectionKey, selection);
  scheduled.length = 0;
  await fleet.reschedule();
  assert.deepEqual(
    scheduled.toSorted((left, right) => left - right),
    [now + 500, now + recoveryPassMs],
  );
  // Only the selection refusal is absorbed: a selection that can't be read still fails the pass.
  await f.storage.put(slotSelectionKey, { ...selection, active: { fenced: false } });
  await assert.rejects(fleet.reschedule());
});
