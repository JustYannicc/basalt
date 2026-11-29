/**
 * The exit-node run (s1380) around the stack: before the deploy, the run's throwaway CA and the
 * gateway image context that trusts it; after it, the Boat machine's control server, the exit
 * node's join and the checks; at the end, the exit node's teardown on the machine and a read-back
 * that Boat holds no machine of this run. The machine's address goes only to the machine itself,
 * the CA's signature and the tunnel's CONNECT; it is never printed.
 */
import { Redacted } from "effect";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BoatError, boatClient, type BoatClient } from "./boat.ts";
import { scratchAuthority, type ScratchAuthority } from "./ca.ts";
import { assertScratchOrigin } from "./checks.ts";
import { runExitChecks } from "./exit-checks.ts";
import { gatewayImageContext } from "./gateway-image.ts";
import { scratchMachine, type ScratchMachine } from "./machine/admin.ts";
import { MachineError } from "./machine/command.ts";
import { agentFact } from "./machine/agent.ts";
import { admitsOnly } from "./machine/firewall.ts";
import { openPolicy } from "./probe.ts";
import { echoPort, machineName, type Mode, type Stage } from "./settings.ts";
import { stageClient } from "./stage-client.ts";

/** Fixed per job, so the destroy step names the same context the deploy built. */
export const gatewayContextPath = (base: string) => join(base, "route-scratch-gateway");

export interface ExitStage {
  readonly authority: ScratchAuthority;
  readonly context: string;
}

export async function prepareExitStage(base: string): Promise<ExitStage> {
  const authority = await scratchAuthority(base);
  try {
    return {
      authority,
      context: await gatewayImageContext(gatewayContextPath(base), authority.certificate),
    };
  } catch (error) {
    await authority.remove();
    throw error;
  }
}

export interface ExitRunInput {
  readonly origin: string;
  readonly key: string;
  readonly boat: BoatClient;
  readonly name: string;
  readonly stage: ExitStage;
  readonly log: (line: string) => void;
  readonly idleMs?: number;
  readonly deadline: number;
}

/**
 * The machine's setup, as named checks: what only a real machine can prove fails here as "setup
 * failed", never as a route result. The control server proves headscale runs with only the
 * capability to bind 443; the join proves the exit's tailscaled runs with every capability dropped
 * and takes its key from a file; the reference proves the exit reaches the echo at the machine's
 * own public address.
 */
export const setupChecks = {
  firewall:
    "setup: the machine's firewall lets in only the control server, STUN, the exit's WireGuard port, the echo and Boat's own agent and tunnel",
  control: "setup: the control server starts with the run's certificate",
  join: "setup: the exit node joins with its one-use key",
  published:
    "setup: with the exit node running, its WireGuard port is the only port Docker publishes",
  reference: "setup: the exit node reaches the echo on its own",
} as const;

/** What the setup needs of the machine. */
export type SetUpMachine = Pick<
  ScratchMachine,
  "ready" | "firewall" | "agentPaths" | "csr" | "install" | "preauthKey"
> & {
  readonly echo: Pick<ScratchMachine["echo"], "mark" | "learn">;
  readonly exit: Pick<ScratchMachine["exit"], "start" | "reference" | "remove" | "gone">;
};

/**
 * A failure's code for the log: the machine's, Boat's and the CA's errors carry codes only (no
 * output, command or address), so the first real run says why a setup step failed.
 */
export const setupFailure = (error: unknown) =>
  error instanceof MachineError ||
  error instanceof BoatError ||
  (error instanceof Error && /^route_scratch_[a-z_]+$/u.test(error.message))
    ? error.message
    : "unexpected";

export interface SetUpInput {
  readonly machine: SetUpMachine;
  readonly authority: Pick<ScratchAuthority, "sign" | "certificate" | "remove">;
  readonly address: Redacted.Redacted<string>;
  readonly echoPort: number;
  readonly log: (line: string) => void;
  /** The route checks, run only once every setup check passed. */
  readonly checks: () => Promise<Record<string, boolean>>;
}

/** Every setup and route check's result. The exit node is removed from the machine whatever happened. */
export async function setUpThenCheck({
  machine,
  authority,
  address,
  echoPort,
  log,
  checks,
}: SetUpInput) {
  const results: Record<string, boolean> = {};
  const step = async (name: string, work: () => Promise<unknown>) => {
    let reason: string | undefined;
    try {
      await work();
      results[name] = true;
    } catch (error) {
      results[name] = false;
      reason = setupFailure(error);
    }
    log(JSON.stringify({ check: name, passed: results[name], ...(reason ? { reason } : {}) }));
    return results[name];
  };
  try {
    /** The machine's inbound policy is open, so its own firewall must hold before anything listens. */
    const walled = async (exitRunning: boolean) => {
      if (!admitsOnly(await machine.firewall(), { echoPort, exitRunning }))
        throw new MachineError("machine_firewall_failed");
    };
    // Read back before the control server starts and before the gateway first reaches the machine.
    const sealed = await step(setupChecks.firewall, async () => {
      await machine.ready();
      await walled(false);
    });
    // The agent's port stays as the provider ships it; where its connections come from is the
    // evidence for narrowing it later. Read while the run's own commands are going through it.
    const agent = async (when: string) =>
      log(
        JSON.stringify({
          ...agentFact(await machine.agentPaths().catch(() => undefined)),
          when,
        }),
      );
    if (sealed) await agent("at setup");
    const ready =
      sealed &&
      (await step(setupChecks.control, async () => {
        try {
          const certificate = await authority.sign(await machine.csr(), Redacted.value(address));
          await machine.install({ cert: certificate, ca: authority.certificate, address });
        } finally {
          // The machine holds its signed certificate now; the CA's key has nothing left to sign.
          await authority.remove();
        }
      }));
    if (
      ready &&
      (await step(setupChecks.join, async () => machine.exit.start(await machine.preauthKey()))) &&
      (await step(setupChecks.published, () => walled(true))) &&
      (await step(setupChecks.reference, async () => {
        // The echo files a request under the case active when it arrives, and drops it otherwise.
        await machine.echo.mark("exit-reference");
        await machine.exit.reference("exit-reference");
        await machine.echo.learn("exit", "exit-reference");
      }))
    )
      Object.assign(results, await checks());
    if (sealed) await agent("after the checks");
    return results;
  } finally {
    // A setup that stopped before the certificate was signed still leaves no CA key behind.
    await authority.remove().catch(() => undefined);
    await machine.exit.remove().catch(() => undefined);
    const gone = await machine.exit.gone().catch(() => false);
    log(JSON.stringify({ exitNodeOnMachine: gone ? "gone" : "remains" }));
  }
}

/** Whether every check passed; a machine Boat doesn't hold throws with a code only. */
export async function exitRun({
  origin,
  key,
  boat,
  name,
  stage,
  log,
  idleMs,
  deadline,
}: ExitRunInput) {
  // The signed envelopes and the sign-in flow go to the scratch stage's own Worker only.
  assertScratchOrigin(origin);
  const found = await boat.findByName(name);
  if (!found || !found.address) throw new Error("route_scratch_machine_missing");
  const machine = scratchMachine(boat, found.sandboxId, { echoPort });
  const address = Redacted.make(found.address);
  // Only the probe's machine is held to the policy; this one's is reported, so a policy Boat has
  // not applied yet shows as itself rather than as a failed setup or route.
  log(JSON.stringify(policyFact(await boat.networkPolicy(found.sandboxId).catch(() => undefined))));
  return setUpThenCheck({
    machine,
    authority: stage.authority,
    address,
    echoPort,
    log,
    checks: async () =>
      (
        await runExitChecks({
          client: stageClient(origin, key, { address: Redacted.value(address), port: echoPort }),
          machine,
          log,
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          now: Date.now,
          idleMs,
          deadline,
        })
      ).results,
  });
}

/** The machine's network policy as a log fact: Boat's own enum values only, nothing else. */
export function policyFact(network: unknown) {
  const policy = network as { source?: unknown; status?: unknown } | null | undefined;
  const known = (value: unknown, values: readonly string[]) =>
    typeof value === "string" && values.includes(value) ? value : "unknown";
  return {
    fact: "the machine's network policy",
    open: openPolicy(network),
    source: known(policy?.source, ["sandbox", "environment", "default"]),
    status: known(policy?.status, ["enforced", "pending", "none"]),
  };
}

/** The read-back after the stack's destroy: Boat holds no machine of this run's name. */
export async function machineGone(boat: BoatClient, name: string) {
  return (await boat.findByName(name)) === undefined;
}

/**
 * The exit-node stage's machine, gateway image and Boat client for one operation, or undefined for
 * the stand-in stage. A destroy names the same stack inputs but never makes a CA: P1's own context
 * stands in for the gateway's, since nothing is built.
 */
export async function exitStage(stage: Stage, mode: Mode, env: NodeJS.ProcessEnv) {
  if (stage !== "test-route-scratch-2") return undefined;
  const token = env.BOAT_API_TOKEN;
  if (!token) throw new Error("Missing Boat credential");
  const base = env.RUNNER_TEMP;
  if (!base) throw new Error("route_scratch_runner_temp_missing");
  const name = machineName(env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT);
  const boat = boatClient({
    fetch: globalThis.fetch,
    token: () => token,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  const prepared = mode === "destroy" ? undefined : await prepareExitStage(base);
  return {
    boat,
    name,
    prepared,
    /** The stack's inputs; the release entry's child inherits them. */
    stackEnv: {
      ROUTE_SCRATCH_MACHINE_NAME: name,
      ROUTE_SCRATCH_GATEWAY_CONTEXT:
        prepared?.context ??
        fileURLToPath(new URL("../../containers/route-gateway/", import.meta.url)),
    },
    outside: {
      remains: async () => !(await machineGone(boat, name)),
      remove: async () => {
        const found = await boat.findByName(name);
        if (found) await boat.remove(found.sandboxId);
      },
    },
  };
}
