// What an automatic refusal at the guard leaves behind, with the real automatic authority and the
// real handler, so the decoder admits each approval first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { automaticBudgetKey, automaticRecoveryAuthority } from "./automatic-authority.ts";
import {
  handleRuntimeRecovery,
  runtimeRecoveryPrefix,
  RuntimeRecovery,
} from "./runtime-recovery.ts";
import type { AutomaticApproval } from "./recovery-approval.ts";
import { signEnvelope } from "./token.ts";

function fixture(checkMs: number) {
  let at = Date.now();
  const boot = crypto.randomUUID();
  let stops = 0;
  const records = new Map<string, unknown>();
  const storage = {
    get: async <T>(key: string) => structuredClone(records.get(key)) as T | undefined,
    put: async (key: string, value: unknown) => {
      records.set(key, structuredClone(value));
    },
  };
  const runtime = {
    instanceId: "a".repeat(64),
    imageHash: "b".repeat(16),
    release: "c".repeat(40),
    running: () => true,
    status: async () => ({ boot_id: boot, started_at: "2026-11-09T00:00:00Z" }),
    // As the lifecycle does: the guard runs directly before the stop.
    restart: async (guard?: () => Promise<void>) => {
      await guard?.();
      stops++;
      return { boot_id: crypto.randomUUID(), started_at: "2026-11-09T00:00:01Z" };
    },
  };
  const recovery = new RuntimeRecovery(
    runtime,
    storage,
    () => at,
    automaticRecoveryAuthority(
      storage,
      "synthetic-pool",
      // The check runs for checkMs, inside the 20 s probe budget.
      async () => {
        at += checkMs;
        return "view-transport";
      },
      () => at,
    ),
  );
  const approval = (lifeMs: number, lastSampleAgoMs = 0): AutomaticApproval => ({
    version: 1,
    action: "restart-automatic",
    operationId: crypto.randomUUID(),
    instanceId: runtime.instanceId,
    imageHash: runtime.imageHash,
    release: runtime.release,
    bootId: boot,
    at,
    expiresAt: at + lifeMs,
    pool: "synthetic-pool",
    selection: "d".repeat(64),
    samples: [
      at - lastSampleAgoMs - 120_000,
      at - lastSampleAgoMs - 60_000,
      at - lastSampleAgoMs,
    ].map((time) => ({
      at: time,
      selection: "d".repeat(64),
      condition: "view-transport" as const,
    })),
  });
  // Through the real handler, so the decoder admits the approval first.
  const post = async (value: AutomaticApproval) => {
    const response = await handleRuntimeRecovery(
      new Request("http://pool/runtime-recovery", {
        method: "POST",
        body: JSON.stringify({
          envelope: await signEnvelope("ab".repeat(32), runtimeRecoveryPrefix, value),
        }),
      }),
      {
        inspectRuntimeRecovery: (id) => recovery.inspect(id),
        recoverRuntime: (a) => recovery.run(a),
      },
      "ab".repeat(32),
    );
    return response.status;
  };
  // Past the decoder, for a clock moved beyond the real one: what the handler would turn into a status.
  const run = (value: AutomaticApproval) =>
    recovery.run(value).then(
      (receipt) => `receipt ${receipt.status}`,
      (error: unknown) =>
        error instanceof Error && "status" in error
          ? `refused ${String(error.status)}`
          : `error ${(error as Error).message} (handler: 503)`,
    );
  return {
    approval,
    post,
    run,
    advance: (ms: number) => {
      at += ms;
    },
    stops: () => stops,
    budget: () =>
      records.get(automaticBudgetKey) as
        | { attempts: { operationId: string; status: string }[] }
        | undefined,
    receipt: (id: string) => records.get(`runtime-recovery-v1:${id}`),
  };
}

test("an automatic approval that expires during its check is refused without consuming an attempt", async () => {
  const f = fixture(15_000);
  // The decoder admits any life up to a minute; this one runs out while its check runs.
  const short = f.approval(10_000);
  assert.equal(await f.post(short), 401);
  assert.equal(f.stops(), 0);
  assert.equal(f.receipt(short.operationId), undefined);
  assert.equal(
    f.budget()?.attempts.some((attempt) => attempt.operationId === short.operationId),
    undefined,
  );
  // Nothing is left to hold the next automatic restart back.
  f.advance(60 * 60_000);
  assert.equal(await f.run(f.approval(60_000)), "receipt ready");
  assert.equal(f.stops(), 1);
});
