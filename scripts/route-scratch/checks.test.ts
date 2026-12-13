/**
 * The checks' schedule: every check ends by its own deadline with a closed word, a check whose
 * prerequisite did not pass reads "not run", and the run always reaches its verdict line.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { test, type TestContext } from "node:test";
import { runSchedule, type Schedule } from "./checks.ts";
import { operate } from "./operate.ts";
import { fakeCloudflare, gatewayImage } from "./test/fake-cloudflare.ts";
import { application, script } from "./test/stage-account.mjs";
import { echoes } from "./tunnel.ts";

/** A run-mode operation with `schedule` as its checks: every line it prints, its verdict last. */
async function run(schedule: Schedule) {
  const accountId = "acct0schedule";
  const fake = fakeCloudflare({ accountId, token: "tok0schedule" });
  fake.live.applications!.splice(0, 1);
  fake.live.scripts!.splice(0, 1);
  fake.live.namespaces!.splice(0, 1);
  fake.live.tags[`${accountId}/${gatewayImage}`] = [];
  const lines: string[] = [];
  const passed = await operate("test-route-scratch-1", "run", {
    account: fake.account(),
    stack: async (action) => {
      if (action === "deploy") {
        fake.live.applications!.push(application({ id: "app-9", name: gatewayImage }));
        fake.live.scripts!.push(script("basalt-route-scratch-1-pool"));
      }
    },
    checks: () => runSchedule(schedule, (line) => lines.push(line)),
    log: (line) => lines.push(line),
  });
  const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const checks = parsed.filter((line) => "check" in line);
  const results = Object.fromEntries(checks.map((line) => [line.check, line.result]));
  return { passed, results, checks, verdict: parsed.at(-1) };
}

/**
 * A relay that accepts the tunnel and then never grants credit or answers, as a stalled gateway
 * would. Resolves `closing` once the client sends its close frame.
 */
async function stalledRelay(t: TestContext) {
  const held: Socket[] = [];
  let closing: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => (closing = resolve));
  const server = createServer((_request, response) => response.writeHead(404).end());
  server.on("upgrade", (request, socket: Socket) => {
    held.push(socket);
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      // Client frames: opcode, a masked length (7 bits, or 16 or 64 more), a 4-byte mask, payload.
      while (pending.length >= 2) {
        const short = pending[1]! & 0x7f;
        const header = 2 + (short === 126 ? 2 : short === 127 ? 8 : 0) + 4;
        if (pending.length < header) return;
        const length =
          short === 126
            ? pending.readUInt16BE(2)
            : short === 127
              ? Number(pending.readBigUInt64BE(2))
              : short;
        if (pending.length < header + length) return;
        if ((pending[0]! & 0x0f) === 0x8) closing();
        pending = pending.subarray(header + length);
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const socket of held) socket.destroy();
    server.close();
  });
  return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/`, closed };
}

test("a stalled transfer reads timed out, is ended, and the run still reaches its verdict", async (t) => {
  const relay = await stalledRelay(t);
  const { passed, results, verdict } = await run([
    {
      name: "50 MB both ways, byte-exact",
      deadlineMs: 500,
      work: (signal) => echoes(relay.url, randomBytes(1024), signal),
    },
    { name: "disconnect is accepted", deadlineMs: 500, work: async () => true },
  ]);
  assert.deepEqual(results, {
    "50 MB both ways, byte-exact": "timed out",
    "disconnect is accepted": "passed",
  });
  assert.deepEqual(verdict, {
    checks: 2,
    failed: [],
    timedOut: ["50 MB both ways, byte-exact"],
    notRun: [],
  });
  assert.equal(passed, false);
  // The timed-out check's tunnel was closed, not left open behind the run.
  await relay.closed;
});

test("a check whose prerequisite did not pass reads not run, and only that failure is counted", async () => {
  const { passed, results, verdict } = await run([
    { name: "a", deadlineMs: 500, work: async () => false },
    { name: "b", deadlineMs: 500, needs: ["a"], work: async () => true },
    { name: "c", deadlineMs: 500, needs: ["b"], work: async () => true },
    { name: "d", deadlineMs: 500, work: async () => true },
    [
      { name: "e", deadlineMs: 500, needs: ["d"], work: async () => true },
      { name: "f", deadlineMs: 500, needs: ["a"], work: async () => true },
    ],
  ]);
  assert.deepEqual(results, {
    a: "failed",
    b: "not run",
    c: "not run",
    d: "passed",
    e: "passed",
    f: "not run",
  });
  assert.deepEqual(verdict, { checks: 6, failed: ["a"], timedOut: [], notRun: ["b", "c", "f"] });
  assert.equal(passed, false);
});

test("a check line says how long the check ran, and one that never ran says nothing of time", async () => {
  const { checks } = await run([
    { name: "a", deadlineMs: 300, work: async () => true },
    {
      name: "b",
      deadlineMs: 300,
      work: (signal) =>
        new Promise((resolve) => signal.addEventListener("abort", () => resolve(false))),
    },
    { name: "c", deadlineMs: 300, needs: ["b"], work: async () => true },
  ]);
  const [a, b, c] = checks;
  assert.deepEqual(Object.keys(a!), ["check", "result", "ms"]);
  assert.ok(
    Number.isInteger(a!.ms) && (a!.ms as number) >= 0 && (a!.ms as number) < 300,
    JSON.stringify(a),
  );
  // A check that ran out of time ran its whole deadline (timers keep whole milliseconds).
  assert.equal(b!.result, "timed out");
  assert.ok(Number.isInteger(b!.ms) && (b!.ms as number) >= 299, JSON.stringify(b));
  assert.deepEqual(c, { check: "c", result: "not run" });
});

test("a run whose every check passes is green, and a check that throws reads failed", async () => {
  assert.equal((await run([{ name: "a", deadlineMs: 500, work: async () => true }])).passed, true);
  const thrown = await run([
    {
      name: "a",
      deadlineMs: 500,
      work: async () => {
        throw new Error("refused");
      },
    },
  ]);
  assert.deepEqual(thrown.results, { a: "failed" });
});
