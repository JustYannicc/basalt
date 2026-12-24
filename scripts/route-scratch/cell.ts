/**
 * The exit-node run's pool cell: main's real pool image, started with its own entrypoint so the
 * node runs standalone from a fixed config, as trial B ran it. No Home and no database are needed,
 * and the only credentials are synthetic. `route_peer.py` is the image's own; the cell's Durable
 * Object installs the same `route-peer.internal` intercept a pool controller does.
 */
import { scratchRoute } from "./identity.ts";

/** The node's own client key; it guards the cell's port, which only the Worker reaches. */
export const cellClientKey = "scratch-client-key";
export const cellPort = 8317;

/** Model aliases the checks call: the routed credential's, and the unrouted baseline's. */
export const cellModels = {
  routedPlain: "routed-plain",
  routedStream: "routed-sse-60",
  routedIdle: "routed-idle-600",
  directPlain: "direct-plain",
} as const;

/**
 * The node config. Both credentials are synthetic and point at the echo stand-in; only the routed
 * one carries the route's loopback SOCKS proxy, so it can leave only through the gateway.
 */
export function cellNodeConfig(echoBase: string) {
  if (!/^http:\/\/(?:\d{1,3}\.){3}\d{1,3}:\d{1,5}$/u.test(echoBase))
    throw new Error("cell_echo_base_invalid");
  const routed = [
    ["scratch-plain", cellModels.routedPlain],
    ["scratch-sse-60", cellModels.routedStream],
    ["scratch-idle-600", cellModels.routedIdle],
  ];
  const models = (pairs: string[][]) =>
    pairs.map(([name, alias]) => `      - name: "${name}"\n        alias: "${alias}"`).join("\n");
  return [
    `host: "0.0.0.0"`,
    `port: ${cellPort}`,
    `auth-dir: "/dev/shm/cell/auths"`,
    `api-keys: ["${cellClientKey}"]`,
    `request-retry: 0`,
    `claude-api-key:`,
    `  - api-key: "synthetic-routed-key"`,
    `    base-url: "${echoBase}"`,
    `    proxy-url: "socks5://${scratchRoute}:x@127.0.0.1:20990"`,
    `    models:`,
    models(routed),
    `  - api-key: "synthetic-direct-key"`,
    `    base-url: "${echoBase}"`,
    `    models:`,
    models([["scratch-plain", cellModels.directPlain]]),
    ``,
  ].join("\n");
}

/**
 * The cell's entrypoint, run by the image's own Python. It writes the config from the environment,
 * starts the image's route peer listener, then runs the node with nothing else in its environment.
 * The node's output goes nowhere: its upstream errors would quote the echo's address, which is
 * the machine's, and container output is kept in the account's logs.
 */
export const cellProgram = `
import os, pathlib, signal, subprocess, sys
from pool.route_peer import RoutePeers
root = pathlib.Path("/dev/shm/cell")
(root / "auths").mkdir(mode=0o700, parents=True, exist_ok=True)
home = root / "home"
home.mkdir(mode=0o700, exist_ok=True)
config = root / "config.yaml"
config.write_text(os.environ.pop("CELL_NODE_CONFIG"))
config.chmod(0o600)
peers = RoutePeers()
peers.start()
node = subprocess.Popen(
    ["/usr/local/bin/cliproxy-node", "-config", str(config)],
    env={"HOME": str(home), "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "TZ": "Etc/UTC", "TMPDIR": "/tmp"},
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)
signal.signal(signal.SIGTERM, lambda *_: node.terminate())
sys.exit(node.wait())
`;
