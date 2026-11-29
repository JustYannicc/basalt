// A started receipt that a reset left behind, read by the real recovery owner and the real
// automatic authority on one fake clock and one in-memory store, as the reset object finds them.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { automaticBudgetKey, automaticRecoveryAuthority } from "./automatic-authority.ts";
import { consumeAutomaticAttempt } from "./automatic-recovery.ts";
import { legacyRestartReplyMs, RuntimeRecovery, type RecoveryReceipt } from "./runtime-recovery.ts";
import type { AutomaticApproval } from "./recovery-approval.ts";

const minute = 60_000;
const day = 24 * 60 * minute;
const expiredLine = "POOL_RECOVERY_RECEIPT_EXPIRED";
const attemptExpiredLine = "POOL_RECOVERY_ATTEMPT_EXPIRED";
const lostOutcomeLine = "POOL_RECOVERY_OUTCOME_AFTER_EXPIRY";

function fixture(t: TestContext) {
  const start = Date.UTC(2026, 10, 29, 2, 0, 0);
  let at = start;
  let boot = crypto.randomUUID();
  let stops = 0;
  let afterStop: (() => Promise<void>) | undefined;
  // While set, a receipt write never returns: the object resets between the attempt and it.
  let cutAtReceipt: (() => void) | undefined;
  const lines: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => void lines.push(args));
  const records = new Map<string, unknown>();
  const storage = {
    get: async <T>(key: string) => structuredClone(records.get(key)) as T | undefined,
    put: async (key: string, value: unknown) => {
      if (cutAtReceipt && key !== automaticBudgetKey) {
        cutAtReceipt();
        return new Promise<void>(() => {});
      }
      records.set(key, structuredClone(value));
    },
  };
  const runtime = {
    instanceId: "a".repeat(64),
    imageHash: "b".repeat(16),
    release: "c".repeat(40),
    running: () => true,
    status: async () => ({ boot_id: boot, started_at: "2026-11-29T00:00:00Z" }),
    // As the lifecycle does: the guard runs directly before the stop.
    restart: async (guard?: () => Promise<void>) => {
      await guard?.();
      stops++;
      const hold = afterStop;
      afterStop = undefined;
      await hold?.();
      boot = crypto.randomUUID();
      return runtime.status();
    },
  };
  /** A fresh owner over the same store and clock, as the object is after a reset or a deploy. */
  const construct = () => {
    const authority = automaticRecoveryAuthority(
      storage,
      "synthetic-pool",
      async () => "view-transport",
      () => at,
    );
    return { authority, recovery: new RuntimeRecovery(runtime, storage, () => at, authority) };
  };
  type Owner = ReturnType<typeof construct>;
  const approval = (): AutomaticApproval => ({
    version: 1,
    action: "restart-automatic",
    operationId: crypto.randomUUID(),
    instanceId: runtime.instanceId,
    imageHash: runtime.imageHash,
    release: runtime.release,
    bootId: boot,
    at,
    expiresAt: at + minute,
    pool: "synthetic-pool",
    selection: "d".repeat(64),
    samples: [at - 2 * minute, at - minute, at].map((time) => ({
      at: time,
      selection: "d".repeat(64),
      condition: "view-transport" as const,
    })),
  });
  /**
   * Runs an approval until its stop and holds the restart there. Never released, it is a restart
   * a reset cut off; released, its outcome arrives as late as the test chooses.
   */
  const held = async (owner: Owner, value: AutomaticApproval) => {
    let release!: (outcome: "ready" | "failed") => void;
    const outcome = new Promise<"ready" | "failed">((resolve) => (release = resolve));
    const stopped = new Promise<void>((resolve) => {
      afterStop = async () => {
        resolve();
        if ((await outcome) === "failed") throw new Error("synthetic restart failure");
      };
    });
    const run = owner.recovery.run(value);
    await Promise.race([stopped, run]);
    return { run, release };
  };
  /** Runs an approval until its started receipt's write, where a reset cuts it off. */
  const cut = async (owner: Owner, value: AutomaticApproval) => {
    const reached = new Promise<void>((resolve) => (cutAtReceipt = resolve));
    const run = owner.recovery.run(value);
    await Promise.race([reached, run]);
    cutAtReceipt = undefined;
  };
  return {
    start,
    construct,
    approval,
    held,
    cut,
    seed: (key: string, value: unknown) => void records.set(key, structuredClone(value)),
    attempt: (owner: Owner, value: AutomaticApproval) =>
      owner.recovery.run(value).then(
        (receipt) => receipt.status,
        (error: Error) => error.message,
      ),
    advance: (ms: number) => {
      at += ms;
    },
    set: (time: number) => {
      at = time;
    },
    stops: () => stops,
    stored: (id: string) => records.get(`runtime-recovery-v1:${id}`) as RecoveryReceipt | undefined,
    attemptStatus: (id: string) =>
      (
        records.get(automaticBudgetKey) as
          | { attempts: { operationId: string; status: string }[] }
          | undefined
      )?.attempts.find((attempt) => attempt.operationId === id)?.status,
    expiries: () => lines.filter((line) => line[0] === expiredLine),
    lostOutcomes: () => lines.filter((line) => line[0] === lostOutcomeLine),
    attemptExpiries: () => lines.filter((line) => line[0] === attemptExpiredLine),
  };
}

test("a receipt a reset left started holds automatic recovery until its bound, then expires once and lets the next attempt go ahead", async (t) => {
  const f = fixture(t);
  const first = f.approval();
  await f.held(f.construct(), first);
  const after = f.construct();
  f.advance(legacyRestartReplyMs);
  assert.equal(await f.attempt(after, f.approval()), "automatic-recovery-uncertain");
  assert.equal(f.stored(first.operationId)?.status, "started");
  assert.equal(f.expiries().length, 0);
  // Past the bound and the instance's half hour, the next attempt runs.
  f.set(f.start + 30 * minute);
  const next = f.approval();
  assert.equal(await f.attempt(after, next), "ready");
  assert.equal(f.stops(), 2);
  assert.equal(f.stored(first.operationId)?.status, "expired");
  assert.equal(f.attemptStatus(first.operationId), "expired");
  assert.equal((await after.recovery.inspect(first.operationId)).receipt?.status, "expired");
  assert.deepEqual(f.expiries(), [[expiredLine, { operationId: first.operationId }]]);
  // Only a started receipt expires: a finished one past the same bound reads as it finished.
  f.advance(legacyRestartReplyMs + 1);
  assert.equal((await after.recovery.inspect(next.operationId)).receipt?.status, "ready");
  assert.equal(f.expiries().length, 1);
});

for (const outcome of ["ready", "failed"] as const) {
  test(`a ${outcome} outcome that arrives after a reset's expiry leaves the receipt and its attempt expired`, async (t) => {
    const f = fixture(t);
    const first = f.approval();
    const late = await f.held(f.construct(), first);
    const after = f.construct();
    f.set(f.start + 30 * minute);
    assert.equal(await f.attempt(after, f.approval()), "ready");
    assert.equal(f.attemptStatus(first.operationId), "expired");
    late.release(outcome);
    // The run answers with the stored receipt, and says in the log how its restart really ended.
    assert.deepEqual(await late.run, f.stored(first.operationId));
    assert.equal((await late.run).status, "expired");
    assert.deepEqual(f.lostOutcomes(), [
      [lostOutcomeLine, { operationId: first.operationId, outcome }],
    ]);
    // The authority's own close, arriving late, keeps the attempt as it expired.
    await after.authority.finish(first.operationId, outcome);
    assert.equal(f.stored(first.operationId)?.status, "expired");
    assert.equal(f.attemptStatus(first.operationId), "expired");
    assert.equal(f.expiries().length, 1);
  });

  test(`a ${outcome} outcome that arrives after an inspection expired the receipt closes its attempt as expired`, async (t) => {
    const f = fixture(t);
    const owner = f.construct();
    const first = f.approval();
    const late = await f.held(owner, first);
    f.advance(legacyRestartReplyMs + 1);
    assert.equal((await owner.recovery.inspect(first.operationId)).receipt?.status, "expired");
    late.release(outcome);
    // The run answers with the stored receipt, and says in the log how its restart really ended.
    assert.deepEqual(await late.run, f.stored(first.operationId));
    assert.equal((await late.run).status, "expired");
    assert.deepEqual(f.lostOutcomes(), [
      [lostOutcomeLine, { operationId: first.operationId, outcome }],
    ]);
    assert.equal(f.stored(first.operationId)?.status, "expired");
    assert.equal(f.attemptStatus(first.operationId), "expired");
    assert.equal(f.expiries().length, 1);
  });
}

test("expired attempts count against the cooldown and the daily limit, so expiries can't loop past them", async (t) => {
  const f = fixture(t);
  const first = f.approval();
  await f.held(f.construct(), first);
  f.advance(legacyRestartReplyMs + 1);
  // The receipt has expired, and its attempt still holds the instance's half hour.
  assert.equal(await f.attempt(f.construct(), f.approval()), "automatic-recovery-cooldown");
  assert.equal(f.stored(first.operationId)?.status, "expired");
  for (let round = 1; round < 3; round++) {
    f.set(f.start + round * 30 * minute);
    await f.held(f.construct(), f.approval());
  }
  f.set(f.start + 90 * minute);
  assert.equal(await f.attempt(f.construct(), f.approval()), "automatic-recovery-daily-limit");
  assert.equal(f.stops(), 3);
  assert.equal(f.expiries().length, 3);
  // A fourth may go ahead only once the first attempt leaves the rolling day.
  f.set(f.start + day - 1);
  assert.equal(await f.attempt(f.construct(), f.approval()), "automatic-recovery-daily-limit");
  f.set(f.start + day);
  assert.equal(await f.attempt(f.construct(), f.approval()), "ready");
  assert.equal(f.stops(), 4);
});

for (const reader of ["inspect", "a repeated run"] as const)
  test(`${reader} of a receipt past its bound says expired, not started or failed`, async (t) => {
    const f = fixture(t);
    const first = f.approval();
    await f.held(f.construct(), first);
    const started = f.stored(first.operationId);
    const after = f.construct();
    const read = async () =>
      reader === "inspect"
        ? (await after.recovery.inspect(first.operationId)).receipt?.status
        : (await after.recovery.run(first)).status;
    f.advance(legacyRestartReplyMs);
    assert.equal(await read(), "started");
    f.advance(1);
    assert.equal(await read(), "expired");
    assert.equal(await read(), "expired");
    assert.deepEqual(f.stored(first.operationId), { ...started, status: "expired" });
    assert.deepEqual(f.expiries(), [[expiredLine, { operationId: first.operationId }]]);
    assert.equal(f.stops(), 1);
  });

test("a stopped-path receipt left started past the bound reads as stored, not expired", async (t) => {
  const f = fixture(t);
  const operationId = crypto.randomUUID();
  // The stopped path's own receipt, tagged by its action, on the same keys and budget.
  const stopped = {
    action: "start-stopped",
    operationId,
    target: { instanceId: "a".repeat(64) },
    generation: 2,
    status: "started",
    startedAt: f.start,
  };
  f.seed(
    automaticBudgetKey,
    consumeAutomaticAttempt(undefined, { operationId, instanceId: "a".repeat(64) }, f.start),
  );
  f.seed(`runtime-recovery-v1:${operationId}`, stopped);
  f.set(f.start + 30 * minute);
  const owner = f.construct();
  assert.deepEqual((await owner.recovery.inspect(operationId)).receipt, stopped);
  assert.equal(await f.attempt(owner, f.approval()), "automatic-recovery-uncertain");
  assert.deepEqual(f.stored(operationId), stopped);
  assert.equal(f.attemptStatus(operationId), "started");
  assert.equal(f.expiries().length, 0);
  assert.equal(f.attemptExpiries().length, 0);
  assert.equal(f.stops(), 0);
});

test("attempts a reset cut off before their receipt expire without one and count against the cooldown and the daily limit", async (t) => {
  const f = fixture(t);
  const first = f.approval();
  await f.cut(f.construct(), first);
  assert.equal(f.stored(first.operationId), undefined);
  f.advance(legacyRestartReplyMs);
  assert.equal(await f.attempt(f.construct(), f.approval()), "automatic-recovery-uncertain");
  f.advance(1);
  // Its own outcome, told apart from a receipt that aged, and it still holds the half hour.
  assert.equal(await f.attempt(f.construct(), f.approval()), "automatic-recovery-cooldown");
  assert.equal(f.attemptStatus(first.operationId), "expired-without-receipt");
  assert.deepEqual(f.attemptExpiries(), [[attemptExpiredLine, { operationId: first.operationId }]]);
  for (let round = 1; round < 3; round++) {
    f.set(f.start + round * 30 * minute);
    await f.cut(f.construct(), f.approval());
  }
  f.set(f.start + 90 * minute);
  assert.equal(await f.attempt(f.construct(), f.approval()), "automatic-recovery-daily-limit");
  assert.equal(f.attemptExpiries().length, 3);
  assert.equal(f.expiries().length, 0);
  assert.equal(f.stops(), 0);
  f.set(f.start + day);
  assert.equal(await f.attempt(f.construct(), f.approval()), "ready");
  assert.equal(f.stops(), 1);
  assert.equal(f.attemptExpiries().length, 3);
});
