import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { probeBudgetMs } from "./availability.ts";
import { poolLifecycle } from "./lifecycle.ts";
import { policyHealthLeaseMs } from "./runtime-health.ts";
import {
  legacyRestartReplyMs,
  recoveryReplyMarginMs,
  RuntimeRecovery,
} from "./runtime-recovery.ts";
import { runtimeStatusReadMs } from "./runtime-slots/forced-restart-timing.ts";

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

/**
 * A legacy root on the fake clock whose every wait runs to its limit: its container ignores
 * SIGTERM, each health read answers one clock step before its lease window closes,
 * and a new Home answers only at its last readiness read before the startup deadline.
 */
async function slowestRoot() {
  const values = new Map<string, unknown>();
  let running = false;
  let boot = 0;
  let startedAt = 0;
  let readyAfterMs = 0;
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
      startedAt = Date.now();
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
        if (Date.now() < startedAt + readyAfterMs) return new Response(null, { status: 503 });
        await wait(policyHealthLeaseMs - stepMs);
        return Response.json({ boot_id: bootId(), started_at: "2026-11-29T00:00:00Z" });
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
      // The current boot's read, at its bound.
      status: async () => {
        await wait(runtimeStatusReadMs);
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
    slowStarts: () => {
      readyAfterMs = poolLifecycle.startupTimeoutMs - 1_000;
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

for (const action of ["restart-automatic", "restart-reviewed"] as const)
  test(`a ${action} whose every wait runs to its limit replies inside the workflow's budget`, async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
    const root = await slowestRoot();
    await timed(context, () => root.lifecycle.warm());
    root.slowStarts();
    const at = Date.now();
    const { value, elapsedMs } = await timed(context, () =>
      root.recovery.run({
        version: 1,
        action,
        operationId: "12345678-1234-4234-8234-123456789abc",
        ...identity,
        bootId: root.bootId(),
        at,
        expiresAt: at + 60_000,
        ...(action === "restart-automatic"
          ? { pool: "0123456789abcdef", selection: "d".repeat(64), samples: [] }
          : {}),
      } as never),
    );
    assert.equal(value.status, "ready");
    // The named waits alone hold the whole path; the margin stays free for storage, the bridge and
    // the stop's destroy. A wait the budget doesn't count fails here.
    assert.ok(
      elapsedMs <= legacyRestartReplyMs - recoveryReplyMarginMs,
      `replied after ${elapsedMs} ms, waits counted ${legacyRestartReplyMs - recoveryReplyMarginMs} ms`,
    );
  });
