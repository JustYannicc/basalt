/**
 * The exit-node run's pool cell, before any paid run: main's pool image, started with the scratch
 * entrypoint exactly as the cell's Durable Object starts it, sends its routed model calls through
 * the image's own route peer and only there, its direct calls straight to the echo, and nothing
 * at all once the route is gone. The echo is the run's own stand-in provider (machine/echo.py), and
 * P3's route stand-in plays route-peer.internal and the gateway. No Home and no database.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  cellClientKey,
  cellModels,
  cellNodeConfig,
  cellPort,
  cellProgram,
} from "../route-scratch/cell.ts";
import { scratchRoute } from "../route-scratch/identity.ts";
import { echoPort } from "../route-scratch/settings.ts";
import { sseCounter } from "../route-scratch/stage-client.ts";

const image = process.env.POOL_TEST_IMAGE;
if (!image) throw new Error("POOL_TEST_IMAGE must name the pool image under test");
const echo = fileURLToPath(new URL("../route-scratch/machine/echo.py", import.meta.url));
const standin = fileURLToPath(
  new URL("../../containers/pool/route_standin_test.py", import.meta.url),
);
const control = "/dev/shm/echo.sock";

function docker(args: string[], timeout = 60_000): string {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout });
  if (result.status !== 0)
    throw new Error(`docker ${args[0]} failed: ${result.stderr.slice(-300)}`);
  return result.stdout.trim();
}

async function until<T>(probe: () => Promise<T | undefined>, timeout = 120_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("The cell rig did not reach the expected state within the test budget");
}

test("the cell's routed calls leave only through its route, direct ones go straight, and a lost route sends nothing", async () => {
  const run = randomBytes(4).toString("hex");
  const network = `route-scratch-cell-${run}`;
  const containers: string[] = [];
  docker(["network", "create", "--internal", network]);
  try {
    const address = (id: string) =>
      docker([
        "inspect",
        "--format",
        `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
        id,
      ]);
    const provider = docker([
      "run",
      "--detach",
      "--name",
      `${network}-echo`,
      "--network",
      network,
      "--volume",
      `${echo}:/echo/echo.py:ro`,
      "--entrypoint",
      "python3",
      image,
      "/echo/echo.py",
      "serve",
      "--port",
      String(echoPort),
      "--control",
      control,
    ]);
    containers.push(provider);
    const ctl = (...args: string[]) =>
      JSON.parse(
        docker([
          "exec",
          provider,
          "python3",
          "/echo/echo.py",
          "ctl",
          "--control",
          control,
          ...args,
        ]),
      ) as Record<string, unknown>;
    await until(async () => (ctl("ping").ok === true ? true : undefined));
    const echoAddress = address(provider);
    // The stand-in dials only the echo: every other CONNECT is refused and recorded.
    const relay = docker([
      "run",
      "--detach",
      "--name",
      `${network}-standin`,
      "--network",
      network,
      "--network-alias",
      "route-peer.internal",
      "--user",
      "0:0",
      "--volume",
      `${standin}:/standin/route_standin_test.py:ro`,
      "--entrypoint",
      "python3",
      image,
      "-I",
      "/standin/route_standin_test.py",
      echoAddress,
      "9000",
    ]);
    containers.push(relay);
    await until(async () =>
      docker(["logs", relay]).includes("ROUTE_STANDIN_READY") ? true : undefined,
    );
    const cell = docker([
      "run",
      "--detach",
      "--name",
      `${network}-cell`,
      "--network",
      network,
      "--memory",
      "512m",
      "--publish",
      `127.0.0.1::${cellPort}`,
      "--env",
      `CELL_NODE_CONFIG=${cellNodeConfig(`http://${echoAddress}:${echoPort}`)}`,
      "--entrypoint",
      "python3",
      image,
      "-c",
      cellProgram,
    ]);
    containers.push(cell);
    const origin = `http://${docker(["port", cell, String(cellPort)])}`;
    const call = async (model: string, stream = false) => {
      const response = await fetch(`${origin}/v1/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cellClientKey}`,
          "Content-Type": "application/json",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model,
          max_tokens: 16,
          stream,
          messages: [{ role: "user", content: "scratch" }],
        }),
        signal: AbortSignal.timeout(60_000),
      });
      const counter = sseCounter();
      counter.push(await response.text());
      return { status: response.status, deltas: counter.deltas, completed: counter.completed };
    };
    await until(async () => {
      const models = await fetch(`${origin}/v1/models`, {
        headers: { Authorization: `Bearer ${cellClientKey}` },
      });
      return models.ok ? true : undefined;
    });

    ctl("mark", "routed");
    assert.equal((await call(cellModels.routedPlain)).status, 200);
    const streamed = await call(cellModels.routedStream, true);
    assert.equal(streamed.status, 200);
    assert.equal(streamed.deltas, 60);
    assert.ok(streamed.completed);
    const routed = ctl("verdict", "routed") as { requests: Record<string, number> };
    assert.equal(routed.requests.other, 2, "both routed calls reached the echo");
    const connects = (
      JSON.parse(
        docker([
          "exec",
          relay,
          "python3",
          "-c",
          "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:9090').read().decode())",
        ]),
      ) as { connects: Array<{ route: string; host: string; refused: boolean }> }
    ).connects;
    assert.ok(connects.length >= 1);
    assert.ok(
      connects.every(
        (entry) => entry.route === scratchRoute && entry.host === echoAddress && !entry.refused,
      ),
    );

    ctl("mark", "direct");
    assert.equal((await call(cellModels.directPlain)).status, 200);
    assert.equal(
      (ctl("verdict", "direct") as { requests: Record<string, number> }).requests.other,
      1,
    );
    assert.equal(
      ctl("same", "routed", "direct").same,
      false,
      "the routed calls came from the route, not the cell",
    );

    // The route is gone: the routed credential is refused and nothing reaches the echo.
    docker(["rm", "--force", relay]);
    ctl("mark", "down");
    assert.notEqual((await call(cellModels.routedPlain)).status, 200);
    const down = ctl("verdict", "down") as { requests: Record<string, number> };
    assert.equal(down.requests.other + down.requests.exit + down.requests.gateway, 0);
  } finally {
    for (const id of containers) spawnSync("docker", ["rm", "--force", id], { timeout: 60_000 });
    spawnSync("docker", ["network", "rm", network], { timeout: 60_000 });
  }
});
