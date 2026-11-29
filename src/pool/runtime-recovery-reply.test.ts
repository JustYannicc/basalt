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
  RuntimeRecovery,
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
      running = false;
      exit();
    },
    signal() {},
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
