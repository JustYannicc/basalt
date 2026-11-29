/**
 * A scratch stage and Boat machine that behave as the route should, with an echo that keeps
 * echo.py's rules: a request counts to the case active when it arrives and is dropped when none
 * is, `learn` fails on a case that saw no caller, a path the run never calls is a stray, and
 * classes are learned per source address. Knobs make it misbehave the ways a broken route could.
 */
import { Redacted } from "effect";
import { cellModels } from "../cell.ts";
import type { Reply } from "../checks.ts";
import { exitHostName, type StageClient } from "../exit-checks.ts";
import type { EchoVerdict, ScratchMachine } from "../machine/admin.ts";

type Address = "exit-address" | "gateway-address" | "cell-address" | "scanner-address";
type Kind = "provider" | "stray";

export interface SimulatedOptions {
  /** One request from the gateway's address while this stop case's fault is in force. */
  readonly leak?: "frozen" | "stopped" | "revoked" | "deleted";
  /**
   * One request from the gateway's address that arrives after this stop case's first read, on
   * the run's next wait, under whatever case is the echo's current one then.
   */
  readonly lateLeak?: "frozen" | "deleted";
  /** While this case is the echo's current one the route reads active but carries nothing. */
  readonly blackholeIn?: string;
  /** The exit never comes back once the relay is no longer forced. */
  readonly deadAfterRelay?: boolean;
  /** The route never forms a direct path. */
  readonly noDirect?: boolean;
  /** A scanner calls a path the run never uses while this case is active. */
  readonly scannerIn?: string;
  /** Thawing the exit fails, and the exit stays frozen. */
  readonly thawFails?: boolean;
  /** Starting the exit again after the stopped case fails, and it stays stopped. */
  readonly restartFails?: boolean;
  /** Approving the exit's routes again after the revoked case fails. */
  readonly approveFails?: boolean;
}

export function simulatedStage(options: SimulatedOptions = {}) {
  let clock = 0;
  const exit = {
    started: false,
    frozen: false,
    stopped: false,
    revoked: false,
    deleted: false,
    relay: false,
    dead: false,
  };
  let whenDown = "stop";
  let approved = false;
  let current: string | undefined;
  const lastRead = new Set<string>();
  const requests: Array<{ case: string; address: Address; kind: Kind }> = [];
  const classes = new Map<Address, "exit" | "gateway">();
  let leaked = false;
  let lateLeaked = false;
  const up = () =>
    exit.started && !exit.frozen && !exit.stopped && !exit.revoked && !exit.deleted && !exit.dead;
  const arrive = (address: Address, kind: Kind = "provider") => {
    if (current !== undefined) requests.push({ case: current, address, kind });
  };
  const reading = () => ({
    state: up() ? "active" : whenDown === "direct" ? "direct_fallback" : "down",
    path: exit.relay || options.noDirect ? "relay" : "direct",
  });
  const reply = (body: Record<string, unknown>, status = 200): Reply => ({ status, body });
  const answer = (status: number, deltas = 0, completed = status === 200) => ({
    status,
    firstByteMs: exit.relay ? 90 : 70,
    deltas,
    completed,
  });
  const lines: string[] = [];

  const client: StageClient = {
    answers: async () => true,
    async acquire(_signal, action, extra = {}) {
      if (action === "start") return reply({ url: "https://login.example.invalid/register/key" });
      if (action === "status") return reply({ state: approved ? "connected" : "waiting" });
      if (action === "exits")
        return reply({ exits: [{ id: "n1", name: `${exitHostName}.tailnet.invalid` }] });
      if (action === "select") {
        whenDown = String((extra as { whenDown?: string }).whenDown);
        return reply({ reading: reading() });
      }
      if (action === "reading") return reply({ reading: reading() });
      return reply({});
    },
    async cell(model, { stream }) {
      clock += 250;
      if (options.scannerIn !== undefined && current === options.scannerIn)
        arrive("scanner-address", "stray");
      if (model === cellModels.directPlain) {
        arrive("cell-address");
        return answer(200);
      }
      if (options.blackholeIn !== undefined && current === options.blackholeIn) return answer(502);
      if (!up()) {
        if (whenDown === "direct" && exit.started) {
          arrive("gateway-address");
          return answer(200);
        }
        if (options.leak !== undefined && options.leak === current && !leaked) {
          leaked = true;
          arrive("gateway-address");
        }
        return answer(502);
      }
      arrive("exit-address");
      if (model === cellModels.routedIdle) clock += 600_000;
      const deltas = model === cellModels.routedPlain ? 0 : 60;
      return answer(200, deltas, stream ? deltas === 60 : true);
    },
    killGateway: async () => true,
    restartCell: async () => true,
    async bulk() {
      if (!up()) return { ok: false, ms: Number.NaN };
      arrive("exit-address");
      return { ok: true, ms: 2_000 };
    },
  };

  const counts = (filter: (entry: (typeof requests)[number]) => boolean) => {
    const found = { exit: 0, gateway: 0, other: 0 };
    for (const entry of requests.filter(filter)) found[classes.get(entry.address) ?? "other"] += 1;
    return found;
  };
  const sources = (caseName: string) =>
    new Set(requests.filter((entry) => entry.case === caseName).map((entry) => entry.address));
  const machine: ScratchMachine = {
    ready: async () => undefined,
    agentPaths: async () => ({ listening: ["any" as const], connections: [] }),
    firewall: async () => ({
      chain: [
        "type filter hook input priority filter; policy drop;",
        "tcp dport 8911 accept",
        "tcp dport { 443, 61443 } accept",
        "udp dport { 3478, 41641 } accept",
      ],
      boatTunnelPort: undefined,
      published: exit.started ? ["41641/udp"] : [],
    }),
    csr: async () =>
      "-----BEGIN CERTIFICATE REQUEST-----\nAA==\n-----END CERTIFICATE REQUEST-----\n",
    install: async () => undefined,
    preauthKey: async () => Redacted.make("hskey-auth-simulated"),
    async approve() {
      approved = true;
    },
    nodes: async () => [
      { id: "1", name: "gateway", online: true, exitApproved: false },
      { id: "2", name: exitHostName, online: !exit.deleted, exitApproved: !exit.revoked },
    ],
    async deleteNode() {
      exit.deleted = true;
    },
    async setExitRoutes(_name, approvedRoutes) {
      if (approvedRoutes && options.approveFails) throw new Error("machine_exit_failed");
      exit.revoked = !approvedRoutes;
    },
    echo: {
      async mark(caseName) {
        current = caseName;
      },
      async learn(cls, caseName) {
        const found = sources(caseName);
        if (!found.size) throw new Error("machine_echo_failed");
        for (const address of found) classes.set(address, cls);
      },
      async verdict(caseName): Promise<EchoVerdict> {
        lastRead.add(caseName);
        return {
          case: caseName,
          requests: counts((entry) => entry.case === caseName && entry.kind === "provider"),
          handshakes: { exit: 0, gateway: 0, other: 0 },
          strays: counts((entry) => entry.case === caseName && entry.kind === "stray"),
          classesKnown: [...new Set(classes.values())],
        };
      },
      async same(a, b) {
        const first = sources(a);
        const second = sources(b);
        return (
          first.size === 1 &&
          [...first].every((address) => second.has(address)) &&
          second.size === 1
        );
      },
      async disjoint(a, b) {
        const first = sources(a);
        const second = sources(b);
        return (
          first.size > 0 && second.size > 0 && ![...first].some((address) => second.has(address))
        );
      },
    },
    exit: {
      async start() {
        exit.started = true;
        return { name: exitHostName };
      },
      async reference() {
        arrive("exit-address");
      },
      // As the real exit's `kill -STOP` and `-CONT` do, a stopped exit can be neither frozen nor
      // thawed: its pid file is gone.
      async freeze() {
        if (exit.stopped) throw new Error("machine_exit_failed");
        exit.frozen = true;
      },
      async thaw() {
        if (options.thawFails || exit.stopped) throw new Error("machine_exit_failed");
        exit.frozen = false;
      },
      async stop() {
        exit.stopped = true;
      },
      async restart() {
        if (options.restartFails) throw new Error("machine_exit_failed");
        exit.stopped = false;
      },
      async relayOnly(on) {
        if (!on && exit.relay && options.deadAfterRelay) exit.dead = true;
        exit.relay = on;
      },
      gone: async () => true,
      remove: async () => undefined,
    },
  };
  return {
    client,
    machine,
    lines,
    deps: {
      client,
      machine,
      log: (line: string) => lines.push(line),
      sleep: async (ms: number, _signal: AbortSignal) => {
        clock += ms;
        if (options.lateLeak !== undefined && lastRead.has(options.lateLeak) && !lateLeaked) {
          lateLeaked = true;
          arrive("gateway-address");
        }
      },
      now: () => clock,
      samples: 5,
    },
  };
}
