import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const refusedTunnel = fileURLToPath(new URL("./test/refused-tunnel.ts", import.meta.url));

test("a refusal that arrives as a failed handshake settles its check and never ends the run", async (t) => {
  // The gateway answers the upgrade with a plain HTTP refusal: no WebSocket ever opens.
  const server = createServer((_request, response) => response.writeHead(404).end());
  server.on("upgrade", (_request, socket) =>
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const child = spawn(
    process.execPath,
    [refusedTunnel, `ws://127.0.0.1:${port}/peer/rt_${"z".repeat(26)}`],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const [status] = (await once(child, "exit")) as [number | null];
  assert.equal(stdout.trim(), "1006");
  assert.equal(status, 0, stderr);
});
