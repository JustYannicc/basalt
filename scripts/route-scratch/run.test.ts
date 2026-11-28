/**
 * run.ts's own wiring: it hands a destroy's end to the stack's run, it operates the stage when the
 * workflow runs it, and an import of it starts nothing. Its own runs use the stack's stand-in in
 * the release entry's place and are refused every request, so they reach no network.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { delimiter, dirname } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { releaseStack } from "./run.ts";
import { StackCut } from "./stack-child.ts";
import { answers, listen, standIn } from "./test/stand-in.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const entry = new URL("./run.ts", import.meta.url);

test("run.ts ends a destroy's stack at the end it is given, and not before", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const local = await listen(t);
  const stack = releaseStack(root, [process.execPath, standIn, local.port, "hold"]);
  const outcome = stack("destroy", "test-route-scratch-1", "key", 60_000).then(
    () => undefined,
    (error: unknown) => error,
  );
  const socket = await local.descendant;
  t.mock.timers.tick(59_999);
  assert.equal(await answers(socket), true, "nothing is ended before its end");
  t.mock.timers.tick(1);
  assert.equal(await answers(socket), false, "its descendant is ended at its end");
  assert.ok((await outcome) instanceof StackCut);
});

/**
 * Runs node with `args` as the workflow's destroy step would, from the repository root: bun's
 * place on PATH holds the stack's stand-in, the credentials are made up, and every request is
 * refused before it is sent. Resolves with its exit code.
 */
async function workflowRun(t: TestContext, port: string, args: readonly string[]) {
  const child = spawn(process.execPath, [...args], {
    cwd: root,
    env: {
      PATH: [
        fileURLToPath(new URL("./test/bin", import.meta.url)),
        dirname(process.execPath),
        "/usr/bin",
        "/bin",
      ].join(delimiter),
      NODE_OPTIONS: `--import=${new URL("./test/offline.mjs", import.meta.url).href}`,
      GITHUB_ACTIONS: "true",
      GITHUB_REF: "refs/heads/main",
      ROUTE_SCRATCH_STAGE: "test-route-scratch-1",
      ROUTE_SCRATCH_MODE: "destroy",
      ROUTE_SCRATCH_GO: "coordinator-2026-11-28-run-entry-test",
      CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      CLOUDFLARE_API_TOKEN: "not-a-token",
      ROUTE_SCRATCH_TEST_PORT: port,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.resume();
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  const [code] = (await once(child, "exit")) as [number | null];
  return code;
}

test("run.ts run as the workflow runs it launches the stack once", async (t) => {
  const local = await listen(t);
  await workflowRun(t, local.port, ["scripts/route-scratch/run.ts"]);
  assert.equal(await local.launches(), 1);
});

test("an import of run.ts launches nothing", async (t) => {
  const local = await listen(t);
  const code = await workflowRun(t, local.port, [
    "--input-type=module",
    "--eval",
    `await import(${JSON.stringify(entry.href)});`,
  ]);
  assert.equal(await local.launches(), 0);
  assert.equal(code, 0);
});
