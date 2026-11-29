import assert from "node:assert/strict";
import { test } from "node:test";
import { forcedStopGraceMs } from "./runtime-slots/forced-restart-timing.ts";

// The production adapter only needs the container API; Node has no Workers global types.
const runtimeModule = "./runtime.worker.ts";
const {
  createPoolLifecycle,
}: {
  createPoolLifecycle(
    ctx: object,
    env: object,
  ): Promise<{ warm(): Promise<unknown>; restart(): Promise<unknown> }>;
} = await import(runtimeModule);

const env = {
  POOL_DATABASE_URL: "postgresql://fixture@database.invalid/pool",
  POOL_MANAGEMENT_KEY: "fixture-management",
  POOL_IMAGE_HASH: "fixture-image",
  POOL_APP_SIGNING_KEY: "ab".repeat(32),
};

/** A container that records every call; `exitsOnSignal` decides whether SIGTERM ends it. */
function runtime(exitsOnSignal: boolean) {
  const calls: string[] = [];
  // Settles on the first stop call of either kind, so a stop that never signals can't hang a test.
  let stopping = () => {};
  const stopped = new Promise<void>((resolve) => (stopping = resolve));
  const values = new Map<string, unknown>();
  let running = false;
  let boot = 0;
  let exit = () => {};
  let exited = Promise.resolve();
  const end = () => {
    running = false;
    exit();
  };
  const context = {
    id: { toString: () => "fixture-runtime" },
    container: {
      get running() {
        return running;
      },
      start() {
        calls.push("start");
        running = true;
        boot++;
        exited = new Promise<void>((resolve) => (exit = resolve));
      },
      async destroy() {
        calls.push("destroy");
        end();
        stopping();
      },
      signal(number: number) {
        calls.push(`signal ${number}`);
        if (exitsOnSignal) end();
        stopping();
      },
      monitor: () => exited,
      async setInactivityTimeout() {},
      getTcpPort() {
        return {
          async fetch() {
            return Response.json({
              boot_id: `fixture-boot-${boot}`,
              started_at: "2026-11-29T00:00:00Z",
            });
          },
        };
      },
    },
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
  return { context, calls, stopped };
}

test("a lifecycle restart sends SIGTERM before any destroy, and no destroy when the container exits in its grace", async (t) => {
  // The grace's timer never fires here, so only the container's exit can end the wait.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const exits = runtime(true);
  const lifecycle = await createPoolLifecycle(exits.context, env);
  await lifecycle.warm();
  exits.calls.length = 0;
  await lifecycle.restart();
  assert.deepEqual(exits.calls, ["signal 15", "start"]);
});

test("a container that outlives its stop grace is destroyed after SIGTERM, never before", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const holds = runtime(false);
  const lifecycle = await createPoolLifecycle(holds.context, env);
  await lifecycle.warm();
  holds.calls.length = 0;
  const restart = lifecycle.restart();
  await holds.stopped;
  t.mock.timers.tick(forcedStopGraceMs - 1);
  await new Promise(setImmediate);
  assert.deepEqual(holds.calls, ["signal 15"]);
  t.mock.timers.tick(1);
  await restart;
  assert.deepEqual(holds.calls, ["signal 15", "destroy", "start"]);
});
