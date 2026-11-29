// A stand-in for the stack's destroy that starts a descendant in its own process group, the way
// the Alchemy CLI starts its workers. The descendant connects to the test's local port, reports its
// pid and its parent's and answers each byte it is sent with one line, so the test sees it alive
// and sees it end (its connection closes) without waiting on time.
//
// Usage: node stack-group.mjs <port> <hold|exit>
//   hold: the command stays until it is ended.
//   exit: the command exits 0 once its descendant is up, leaving the descendant behind.
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

const [port, mode] = process.argv.slice(2);

if (mode === "descendant") {
  const socket = connect(Number(port), "127.0.0.1", () => {
    socket.write(`${process.pid} ${process.ppid}\n`);
    process.stdout.write("up\n");
  });
  socket.on("data", () => socket.write("alive\n"));
} else {
  const descendant = spawn(process.execPath, [fileURLToPath(import.meta.url), port, "descendant"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  descendant.stdout.once("data", () => {
    if (mode === "exit") process.exit(0);
  });
}
