/**
 * The local port the stack's stand-in (stack-group.mjs) reports to. Each launch's descendant
 * connects once, so a test sees it alive, sees it end (its connection closes) and counts launches
 * without waiting on time.
 */
import { once } from "node:events";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

export const standIn = fileURLToPath(new URL("./stack-group.mjs", import.meta.url));

/**
 * A local port; `descendant` is the connection of the first launch's descendant once it reports.
 * Should a test fail before a stand-in ends, it is ended after the test by the pids it reported,
 * so a failure never leaves it running or holds the test open.
 */
export async function listen(t: TestContext) {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const connections: Socket[] = [];
  const reported = new Map<Socket, number[]>();
  let first: (socket: Socket) => void = () => undefined;
  const descendant = new Promise<Socket>((resolve) => (first = resolve));
  server.on("connection", (socket) => {
    connections.push(socket);
    socket.on("error", () => undefined);
    socket.once("data", (chunk: Buffer) => {
      reported.set(socket, String(chunk).trim().split(" ").map(Number));
      first(socket);
    });
  });
  t.after(() => {
    for (const [socket, pids] of reported)
      if (!socket.closed)
        for (const pid of pids)
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already ended.
          }
    for (const socket of connections) socket.destroy();
    server.close();
  });
  const port = (server.address() as AddressInfo).port;

  /**
   * How many launches have connected so far. A connection of the test's own marks the count: the
   * port accepts in arrival order, so every launch that connected before it is counted.
   */
  async function launches() {
    const mark = connect(port, "127.0.0.1");
    mark.on("error", () => undefined);
    await once(mark, "connect");
    const at = await new Promise<number>((resolve) => {
      const find = () => {
        const index = connections.findIndex((socket) => socket.remotePort === mark.localPort);
        if (index === -1) return;
        server.off("connection", find);
        resolve(index);
      };
      server.on("connection", find);
      find();
    });
    connections[at]!.destroy();
    connections.splice(at, 1);
    mark.destroy();
    return at;
  }

  return { port: String(port), descendant, launches };
}

/** Whether the descendant still answers; false once its connection is closed. */
export const answers = (socket: Socket) =>
  new Promise<boolean>((resolve) => {
    if (socket.closed) return resolve(false);
    socket.once("data", () => resolve(true));
    socket.once("close", () => resolve(false));
    socket.write("?");
  });
