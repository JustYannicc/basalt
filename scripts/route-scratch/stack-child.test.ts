/**
 * The stack's destroy runs in a process group of its own: ended at its end with everything it
 * started, and nothing it started outlives it. Its descendant reports to a local port, so the test
 * sees it alive and sees it end without waiting on time.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runStack, StackCut } from "./stack-child.ts";

const fixture = fileURLToPath(new URL("./test/stack-group.mjs", import.meta.url));

/**
 * A local port; `descendant` is the connection of the stand-in's descendant once it reports.
 * Should the test fail before the stand-in ends, it is ended after the test by the pids it
 * reported, so a failure never leaves it running or holds the test open.
 */
async function listen(t: TestContext) {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const reported: number[] = [];
  let connection: Socket | undefined;
  const descendant = new Promise<Socket>((resolve) =>
    server.once("connection", (socket) => {
      connection = socket;
      socket.on("error", () => undefined);
      socket.once("data", (chunk: Buffer) => {
        reported.push(...String(chunk).trim().split(" ").map(Number));
        resolve(socket);
      });
    }),
  );
  t.after(() => {
    if (connection && !connection.closed)
      for (const pid of reported)
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already ended.
        }
    connection?.destroy();
    server.close();
  });
  return { port: String((server.address() as AddressInfo).port), descendant };
}

/** Whether the descendant still answers; false once its connection is closed. */
const answers = (socket: Socket) =>
  new Promise<boolean>((resolve) => {
    if (socket.closed) return resolve(false);
    socket.once("data", () => resolve(true));
    socket.once("close", () => resolve(false));
    socket.write("?");
  });
const ended = (socket: Socket) => (socket.closed ? Promise.resolve() : once(socket, "close"));

test("the stack's destroy is ended at its end, its descendants with it, and not before", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const local = await listen(t);
  const outcome = runStack(process.execPath, [fixture, local.port, "hold"], {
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
  assert.ok((await outcome) instanceof StackCut);
  await ended(socket);
});

test("whatever the stack's destroy leaves running is ended when it exits", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const local = await listen(t);
  await runStack(process.execPath, [fixture, local.port, "exit"], {
    endAt: 240_000,
    now: () => 0,
  });
  await ended(await local.descendant);
});

test("a failed or unstartable stack destroy says so in closed words", async () => {
  await assert.rejects(
    runStack(process.execPath, ["--eval", "process.exit(3)"], { endAt: Date.now() + 60_000 }),
    (error: unknown) =>
      error instanceof Error && !(error instanceof StackCut) && /exit 3$/u.test(error.message),
  );
  await assert.rejects(
    runStack(fileURLToPath(new URL("./test/missing-command", import.meta.url)), [], {
      endAt: Date.now() + 60_000,
    }),
    /could not start$/u,
  );
});
