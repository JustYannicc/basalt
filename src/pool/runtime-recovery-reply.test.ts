import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { probeBudgetMs } from "./availability.ts";
import { poolLifecycle } from "./lifecycle.ts";
import { policyHealthLeaseMs } from "./runtime-health.ts";
import {
  legacyRestartReplyMs,
  recoveryApprovalLifeMs,
  recoveryApprovalSkewMs,
  recoveryReplyMarginMs,
  RecoveryRefused,
  RuntimeRecovery,
  type RecoveryApproval,
} from "./runtime-recovery.ts";

// The production adapter only needs the container API; Node has no Workers global types.
const runtimeModule = "./runtime.worker.ts";
const {
  createPoolLifecycle,
}: {
  createPoolLifecycle(
    ctx: object,
    env: object,
  ): Promise<{
    warm(): Promise<unknown>;
    restart(beforeStop?: () => Promise<void>): Promise<never>;
  }>;
} = await import(runtimeModule);

const env = {
  POOL_DATABASE_URL: "postgresql://fixture@database.invalid/pool",
  POOL_MANAGEMENT_KEY: "fixture-management",
  POOL_IMAGE_HASH: "b".repeat(16),
  POOL_APP_SIGNING_KEY: "ab".repeat(32),
};
const identity = {
  instanceId: "a".repeat(64),
  imageHash: env.POOL_IMAGE_HASH,
  release: "c".repeat(40),
};
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** The fake clock moves in steps this long; a read answering within a step of its limit wins it. */
const stepMs = 100;
const settled = () => new Promise((resolve) => setImmediate(resolve));
const answer = (boot: string) =>
  Response.json({ boot_id: boot, started_at: "2026-11-29T00:00:00Z" });

/**
 * A legacy root on the fake clock whose every wait runs to its limit:
 * - its container ignores SIGTERM;
 * - each health read answers one clock step before its lease window closes;
 * - after the restart, Home refuses until a last readiness read that starts one step before the
 *   startup deadline, and with `neverReady` that read never answers at all;
 * - before it, the first boot's readiness reads refuse until `answersFrom`.
 */
async function slowestRoot(neverReady: boolean) {
  const values = new Map<string, unknown>();
  let running = false;
  let boot = 0;
  let restarted = false;
  let answersFrom = 0;
  let stops = 0;
  let firstRead: number | undefined;
  let exit = () => {};
  let exited = Promise.resolve();
  const bootId = () => `0000000${boot}-1111-4111-8111-111111111111`;
  const container = {
    get running() {
      return running;
    },
    start() {
      running = true;
      boot++;
      firstRead = undefined;
      exited = new Promise<void>((resolve) => (exit = resolve));
    },
    async destroy() {
      stops++;
      running = false;
      exit();
    },
    signal() {
      stops++;
    },
    monitor: () => exited,
    async setInactivityTimeout() {},
    getTcpPort: () => ({
      async fetch() {
        if (!restarted || boot === 1) {
          if (Date.now() < answersFrom) return new Response(null, { status: 503 });
          await wait(policyHealthLeaseMs - stepMs);
          return answer(bootId());
        }
        const now = Date.now();
        firstRead ??= now;
        const lastRead = firstRead + poolLifecycle.startupTimeoutMs - stepMs;
        if (now >= lastRead) {
          if (neverReady) return new Promise<Response>(() => {});
          await wait(policyHealthLeaseMs - stepMs);
          return answer(bootId());
        }
        // A refusal slow enough that, after the retry wait, the next read lands at the last one.
        const delay = lastRead - poolLifecycle.readinessRetryMs - now;
        if (delay >= 0 && delay < policyHealthLeaseMs - stepMs) await wait(delay);
        return new Response(null, { status: 503 });
      },
    }),
  };
  const ctx = {
    id: { toString: () => identity.instanceId },
    container,
    storage: {
      async get(key: string) {
        return values.get(key);
      },
      async put(key: string, value: unknown) {
        values.set(key, value);
      },
      async getAlarm() {
        return null;
      },
      async setAlarm() {},
    },
    waitUntil() {},
  };
  const lifecycle = await createPoolLifecycle(ctx, env);
  const recovery = new RuntimeRecovery(
    {
      ...identity,
      running: () => running,
      // The current boot's read, one clock step before its lease window closes.
      status: async () => {
        await wait(policyHealthLeaseMs - stepMs);
        return { boot_id: bootId(), started_at: "2026-11-29T00:00:00Z" };
      },
      restart: (beforeStop) => lifecycle.restart(beforeStop),
    },
    {
      get: async <T>(key: string) => values.get(key) as T | undefined,
      put: async (key, receipt) => void values.set(key, receipt),
    },
    Date.now,
    {
      // The check acts only on a view probe that ran out its budget.
      check: () => wait(probeBudgetMs),
      consume: async () => {},
      finish: async () => {},
    },
  );
  return {
    lifecycle,
    recovery,
    bootId,
    slowFromNow: () => {
      restarted = true;
    },
    firstBootAnswersFrom: (at: number) => {
      answersFrom = at;
    },
    stops: () => stops,
    receipt: (operationId: string) => values.get(`runtime-recovery-v1:${operationId}`),
  };
}

/** Moves the fake clock in small steps until the work settles, and says how long it took. */
async function timed<T>(context: TestContext, work: () => Promise<T>) {
  const began = Date.now();
  let done = false;
  const result = work().finally(() => (done = true));
  while (!done) {
    await settled();
    context.mock.timers.tick(stepMs);
  }
  return { value: await result, elapsedMs: Date.now() - began };
}

const cases = {
  replies: { neverReady: false, unserved: false },
  fails: { neverReady: true, unserved: false },
  "replies after an unserved warm that runs to the approval's expiry": {
    neverReady: false,
    unserved: true,
  },
  "fails after an unserved warm that runs to the approval's expiry": {
    neverReady: true,
    unserved: true,
  },
};

for (const action of ["restart-automatic", "restart-reviewed"] as const)
  for (const [name, { neverReady, unserved }] of Object.entries(cases))
    test(`a ${action} whose every wait runs to its limit ${name} inside the workflow's budget`, async (context) => {
      context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
      const root = await slowestRoot(neverReady);
      if (unserved) {
        // A first start that never answered leaves the container running and the lifecycle
        // unserved, so a warm runs a whole readiness loop.
        root.firstBootAnswersFrom(Number.POSITIVE_INFINITY);
        await timed(context, () => root.lifecycle.warm().catch(() => {}));
      } else await timed(context, () => root.lifecycle.warm());
      root.slowFromNow();
      // The POST arrives now, signed as far ahead of this clock as the decoder admits, so the
      // approval lives as long as it can.
      const at = Date.now() + recoveryApprovalSkewMs;
      const expiresAt = at + recoveryApprovalLifeMs;
      if (unserved) {
        // The warm in flight answers as late as still lets the approval admit the stop: after it
        // the check and the boot read run, then the approval's last check a clock step before its
        // expiry.
        const afterWarmMs =
          (action === "restart-automatic" ? probeBudgetMs : 0) + policyHealthLeaseMs;
        root.firstBootAnswersFrom(expiresAt - afterWarmMs - policyHealthLeaseMs - stepMs);
      }
      const { value, elapsedMs } = await timed(context, () => {
        // A model request's warm is in flight when the restart arrives; the restart waits it out.
        void root.lifecycle.warm().catch(() => {});
        return root.recovery.run({
          version: 1,
          action,
          operationId: "12345678-1234-4234-8234-123456789abc",
          ...identity,
          bootId: root.bootId(),
          at,
          expiresAt,
          ...(action === "restart-automatic"
            ? { pool: "0123456789abcdef", selection: "d".repeat(64), samples: [] }
            : {}),
        } as never);
      });
      assert.equal(value.status, neverReady ? "failed" : "ready");
      // The named waits alone hold the whole path; the margin stays free for storage, the bridge
      // and the stop's destroy. A wait the budget doesn't count fails here.
      assert.ok(
        elapsedMs <= legacyRestartReplyMs - recoveryReplyMarginMs,
        `replied after ${elapsedMs} ms, waits counted ${legacyRestartReplyMs - recoveryReplyMarginMs} ms`,
      );
    });

/** An approval for `action`, signed as far ahead of this clock as the decoder admits. */
function approval(action: RecoveryApproval["action"], bootId: string, operationId: string) {
  const at = Date.now() + recoveryApprovalSkewMs;
  return {
    version: 1,
    action,
    operationId,
    ...identity,
    at,
    expiresAt: at + recoveryApprovalLifeMs,
    ...(action === "restart" ? {} : { release: identity.release, bootId }),
    ...(action === "restart-automatic"
      ? { pool: "0123456789abcdef", selection: "d".repeat(64), samples: [] }
      : {}),
  } as RecoveryApproval;
}

/** A root whose first start never answered, so a warm in flight runs a whole readiness loop. */
async function unservedRoot(context: TestContext) {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  const root = await slowestRoot(false);
  root.firstBootAnswersFrom(Number.POSITIVE_INFINITY);
  await timed(context, () => root.lifecycle.warm().catch(() => {}));
  root.slowFromNow();
  return root;
}

for (const action of ["restart", "restart-reviewed", "restart-automatic"] as const)
  test(`a ${action} whose approval expires at its guard stops nothing and leaves no started receipt`, async (context) => {
    const root = await unservedRoot(context);
    const stopsBefore = root.stops();
    const signed = approval(action, root.bootId(), crypto.randomUUID());
    // The automatic route's warm ends inside the approval, so its own check runs it out and only
    // the guard's last check refuses; the others' warm ends past it, so the first check does.
    root.firstBootAnswersFrom(
      action === "restart-automatic"
        ? signed.expiresAt - probeBudgetMs / 2
        : signed.expiresAt + poolLifecycle.readinessRetryMs,
    );
    const { value, elapsedMs } = await timed(context, () => {
      void root.lifecycle.warm().catch(() => {});
      return root.recovery.run(signed).then(
        () => "restarted",
        (error: unknown) => error,
      );
    });
    assert.ok(value instanceof RecoveryRefused, `the run ended ${String(value)}`);
    assert.equal(value.status, 401);
    assert.equal(root.stops(), stopsBefore);
    assert.equal(root.receipt(signed.operationId), undefined);
    assert.ok(
      elapsedMs <= legacyRestartReplyMs - recoveryReplyMarginMs,
      `refused after ${elapsedMs} ms`,
    );
  });

test("a workflow restart queued behind a plain restart replies inside the workflow's budget", async (context) => {
  const root = await unservedRoot(context);
  const plain = approval("restart", root.bootId(), crypto.randomUUID());
  const reviewed = approval("restart-reviewed", root.bootId(), crypto.randomUUID());
  // The warm in flight ends as late as still lets the plain restart's guard pass, so it stops and
  // starts the container while the reviewed one waits behind it.
  root.firstBootAnswersFrom(
    plain.expiresAt - poolLifecycle.readinessRetryMs - policyHealthLeaseMs - 3 * stepMs,
  );
  const { value, elapsedMs } = await timed(context, () => {
    void root.lifecycle.warm().catch(() => {});
    const first = root.recovery.run(plain);
    const queued = root.recovery.run(reviewed).then(
      () => "restarted",
      (error: unknown) => error,
    );
    return Promise.all([first, queued]);
  });
  const [ran, queued] = value;
  assert.equal(ran.status, "ready");
  assert.ok(queued instanceof RecoveryRefused, `the queued run ended ${String(queued)}`);
  assert.equal(queued.status, 401);
  assert.equal(root.receipt(reviewed.operationId), undefined);
  assert.ok(
    elapsedMs <= legacyRestartReplyMs - recoveryReplyMarginMs,
    `replied after ${elapsedMs} ms`,
  );
});

test("a plain restart whose approval expires behind a warm in flight is refused, and so is the restart queued behind it", async (context) => {
  const root = await unservedRoot(context);
  const stopsBefore = root.stops();
  const plain = approval("restart", root.bootId(), crypto.randomUUID());
  const reviewed = approval("restart-reviewed", root.bootId(), crypto.randomUUID());
  // The warm in flight outlasts both approvals: a guard checked before it would stop late.
  root.firstBootAnswersFrom(plain.expiresAt + 30_000);
  const { value, elapsedMs } = await timed(context, () => {
    void root.lifecycle.warm().catch(() => {});
    const ended = (approval: RecoveryApproval) =>
      root.recovery.run(approval).then(
        () => "restarted",
        (error: unknown) => error,
      );
    return Promise.all([ended(plain), ended(reviewed)]);
  });
  for (const ended of value) {
    assert.ok(ended instanceof RecoveryRefused, `a run ended ${String(ended)}`);
    assert.equal(ended.status, 401);
  }
  assert.equal(root.stops(), stopsBefore);
  assert.equal(root.receipt(plain.operationId), undefined);
  assert.equal(root.receipt(reviewed.operationId), undefined);
  assert.ok(
    elapsedMs <= legacyRestartReplyMs - recoveryReplyMarginMs,
    `refused after ${elapsedMs} ms`,
  );
});
