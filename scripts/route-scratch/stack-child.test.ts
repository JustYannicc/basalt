/**
 * The stack's destroy runs in a process group of its own: ended at its end with everything in that
 * group, and an interrupt of this run reaches the group too. Its descendant reports to a local
 * port, so the test sees it alive and sees it end without waiting on time.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runStack, StackCut } from "./stack-child.ts";
import { answers, listen, standIn } from "./test/stand-in.ts";

test("the stack's destroy is ended at its end, its descendants with it, and not before", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const local = await listen(t);
  const outcome = runStack(process.execPath, [standIn, local.port, "hold"], {
    endAt: 240_000,
    now: () => 0,
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  const socket = await local.descendant;
  t.mock.timers.tick(239_999);
  assert.equal(await answers(socket), true, "nothing is ended before its end");
  t.mock.timers.tick(1);
  assert.equal(await answers(socket), false, "its descendant is ended at its end");
  assert.ok((await outcome) instanceof StackCut);
});

test("whatever the stack's destroy leaves running is ended when it exits", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const local = await listen(t);
  await runStack(process.execPath, [standIn, local.port, "exit"], {
    endAt: 240_000,
    now: () => 0,
  });
  assert.equal(await answers(await local.descendant), false, "its descendant is ended with it");
});

for (const signal of ["SIGINT", "SIGTERM"] as const)
  test(`a ${signal} of this run reaches the stack's whole group`, async (t) => {
    const local = await listen(t);
    // Only the listener runStack adds is called: the test runner may hold one of its own.
    const before = new Set(process.listeners(signal));
    const outcome = runStack(process.execPath, [standIn, local.port, "hold"], {}).then(
      () => undefined,
      (error: unknown) => error,
    );
    const socket = await local.descendant;
    const added = process.listeners(signal).filter((listener) => !before.has(listener));
    assert.equal(added.length, 1);
    added[0]!(signal);
    assert.equal(await answers(socket), false, "its descendant is ended by the interrupt");
    const error = await outcome;
    assert.ok(error instanceof Error && !(error instanceof StackCut));
    assert.match(error.message, new RegExp(`${signal}$`, "u"));
    assert.ok(!process.listeners(signal).includes(added[0]!), "its listener is gone once it ends");
  });

test("a failed or unstartable stack destroy says so in closed words", async () => {
  await assert.rejects(
    runStack(process.execPath, ["--eval", "process.exit(3)"], { endAt: Date.now() + 60_000 }),
    (error: unknown) =>
      error instanceof Error && !(error instanceof StackCut) && error.message.endsWith("exit 3"),
  );
  await assert.rejects(
    runStack(fileURLToPath(new URL("./test/missing-command", import.meta.url)), [], {
      endAt: Date.now() + 60_000,
    }),
    /could not start$/u,
  );
});
