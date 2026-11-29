/**
 * The exit-node run (s1380) around the stack: before the deploy, the run's throwaway CA and the
 * gateway image context that trusts it; after it, the Boat machine's control server, the exit
 * node's join and the checks; at the end, the exit node's teardown on the machine and a read-back
 * that Boat holds no machine of this run. The machine's address goes only to the machine itself,
 * the CA's signature and the tunnel's CONNECT; it is never printed.
 */
import { Redacted } from "effect";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { BoatError, boatClient, maxLifetimeSeconds, type BoatClient } from "./boat.ts";
import { scratchAuthority, type ScratchAuthority } from "./ca.ts";
import {
  assertScratchOrigin,
  runSchedule,
  type Check,
  type CheckOutcome,
  type Schedule,
} from "./checks.ts";
import { exitSchedule, kindOf } from "./exit-checks.ts";
import { operate, type OperateDependencies } from "./operate.ts";
import type { ScratchAccount } from "./cloudflare.ts";
import { StackCut, teardownBudgetMs } from "./stack-child.ts";
import { gatewayImageContext } from "./gateway-image.ts";
import { recordedMachines } from "./machine-ids.ts";
import { scratchMachine, type ScratchMachine } from "./machine/admin.ts";
import { MachineError } from "./machine/command.ts";
import { agentFact } from "./machine/agent.ts";
import { admitsOnly } from "./machine/firewall.ts";
import { openPolicy } from "./probe.ts";
import { echoPort, exitRunLimits, machineName, type Mode, type Stage } from "./settings.ts";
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
}

/**
 * The machine's setup, as named checks: what only a real machine can prove fails here as "setup
 * failed", never as a route result. The control server proves headscale runs with only the
 * capability to bind 443; the join proves the exit's tailscaled runs with every capability dropped
 * and takes its key from a file; the reference proves the exit reaches the echo at the machine's
 * own public address.
 */
export const setupChecks = {
  capped: `setup: Boat stops the machine by itself, no sooner than ${maxLifetimeSeconds / 60} minutes after its creation and no later than ${maxLifetimeSeconds / 60} minutes from now`,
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
  /** Boat's own record of the machine's lifetime cap holds the run's lifetime. */
  readonly capped: () => Promise<boolean>;
}

export interface CapRecord {
  readonly ttlSeconds?: unknown;
  readonly archiveAfter?: unknown;
  readonly createdAt?: unknown;
}

/** Boat starts a stop within about 5 seconds of the time it records. */
const capSlackMs = 10_000;
const timeOf = (value: unknown) => (typeof value === "string" ? Date.parse(value) : Number.NaN);

/**
 * Boat holds the cap set at creation. Its record keeps the full lifetime, and the stop time is no
 * earlier than a lifetime after the creation, so a plan or fair-use limit that shortened it fails.
 * The stop time is also no later than a lifetime from now. Boat moves it forward only while its own
 * agent works, and the run never prompts that agent; either way the machine stops at most a
 * lifetime after the run last touched it.
 */
export function lifetimeCapped(machine: CapRecord | undefined, now: number) {
  const lifetimeMs = maxLifetimeSeconds * 1_000;
  const stops = timeOf(machine?.archiveAfter);
  return (
    machine?.ttlSeconds === maxLifetimeSeconds &&
    stops > now &&
    stops >= timeOf(machine.createdAt) + lifetimeMs - capSlackMs &&
    stops <= now + lifetimeMs + capSlackMs
  );
}

/**
 * Stage 2's deploy is cut at its own limit, so the run step's worst case is that limit plus the
 * summed check deadlines. A cut reads as the deploy's; stage 1 never passes through here.
 */
export function cutDeploy(
  stack: OperateDependencies["stack"],
  now: () => number = Date.now,
): OperateDependencies["stack"] {
  return async (action, stage, signingKey, endAt) => {
    if (action !== "deploy" || endAt !== undefined) return stack(action, stage, signingKey, endAt);
    try {
      await stack(action, stage, signingKey, now() + exitRunLimits.deploy * 60_000);
    } catch (error) {
      if (error instanceof StackCut)
        throw new Error("The scratch stack's deploy ran past its limit and was ended");
      throw error;
    }
  };
}

/**
 * The setup rows, each needing the one before. A failure prints its code on its own line, then the
 * schedule prints the row's closed word.
 */
export function setupSchedule({
  machine,
  authority,
  address,
  echoPort,
  log,
  capped,
}: SetUpInput): Schedule {
  const step = (
    name: string,
    deadlineMs: number,
    work: () => Promise<unknown>,
    needs?: string,
  ) => ({
    name,
    deadlineMs,
    ...(needs ? { needs: [needs] } : {}),
    work: async () => {
      try {
        await work();
        return true;
      } catch (error) {
        log(JSON.stringify({ check: name, reason: setupFailure(error) }));
        return false;
      }
    },
  });
  /** The machine's inbound policy is open, so its own firewall must hold before anything listens. */
  const walled = async (exitRunning: boolean) => {
    if (!admitsOnly(await machine.firewall(), { echoPort, exitRunning }))
      throw new MachineError("machine_firewall_failed");
  };
  return [
    // A provider that refused the requested lifetime, or shortened it, fails here before anything
    // reaches the machine.
    step(setupChecks.capped, 30_000, async () => {
      if (!(await capped())) throw new Error("route_scratch_lifetime_refused");
    }),
    // Read back before the control server starts and before the gateway first reaches the machine.
    // The machine's own wait for its setup script is five minutes.
    step(
      setupChecks.firewall,
      330_000,
      async () => {
        await machine.ready();
        await walled(false);
        await agentRead(machine, log, "at setup");
      },
      setupChecks.capped,
    ),
    step(
      setupChecks.control,
      120_000,
      async () => {
        try {
          const certificate = await authority.sign(await machine.csr(), Redacted.value(address));
          await machine.install({ cert: certificate, ca: authority.certificate, address });
        } finally {
          // The machine holds its signed certificate now; the CA's key has nothing left to sign.
          await authority.remove();
        }
      },
      setupChecks.firewall,
    ),
    step(
      setupChecks.join,
      150_000,
      async () => machine.exit.start(await machine.preauthKey()),
      setupChecks.control,
    ),
    step(setupChecks.published, 60_000, () => walled(true), setupChecks.join),
    step(
      setupChecks.reference,
      90_000,
      async () => {
        // The echo files a request under the case active when it arrives, and drops it otherwise.
        await machine.echo.mark("exit-reference");
        await machine.exit.reference("exit-reference");
        await machine.echo.learn("exit", "exit-reference");
      },
      setupChecks.published,
    ),
  ];
}

/**
 * The agent's port stays as the provider ships it; where its connections come from is the evidence
 * for narrowing it later. Read while the run's own commands are going through it.
 */
async function agentRead(
  machine: Pick<SetUpMachine, "agentPaths">,
  log: (line: string) => void,
  when: string,
) {
  log(JSON.stringify({ ...agentFact(await machine.agentPaths().catch(() => undefined)), when }));
}

/** A machine command ignores a check's signal; the longest one ends 135 s after it started. */
export const settleMs = 150_000;
/** What the run step's sum allows the end of the run (`endOfRun`); measured in `worst-case.test.ts`. */
export const teardownMs = 200_000;
/**
 * What the run step's sum allows the reads around the schedule that no check's deadline holds:
 * operate's inventories and the stage's origin, Boat's find, policy and last stop-time read.
 * Measured in `worst-case.test.ts`, with the account it assumes.
 */
export const accountReadsMs = 570_000;

/**
 * The account `accountReadsMs` is measured against, and the most stage 2's run step reads: each
 * account-wide list (applications, Durable Object namespaces, Worker scripts, 100 a page) at most
 * `listPages` pages, and the tag lists of at most `repositories` image repositories, this stage's
 * applications' own, each at most `tagPages` (the registry ends a list with an empty, linked page).
 * `pageGuard` holds the run to it.
 */
export const inventoryAssumption = { listPages: 2, tagPages: 3, repositories: 2 } as const;

const listKinds = [
  ["applications", /\/containers\/applications$/u],
  ["namespaces", /\/workers\/durable_objects\/namespaces$/u],
  ["scripts", /\/workers\/scripts$/u],
] as const;

/** An inventory that would read past `inventoryAssumption`: the run step's measurement no longer holds. */
export const inventoryOutgrown = "route_scratch_inventory_outgrew_its_measurement";

/**
 * A fetch that holds the stage's inventories to `inventoryAssumption`: a list page, a tag page or a
 * repository past it is refused before it is sent, with a fixed line naming the list, so the run
 * step ends red rather than running past what it was measured for. As each list ends, its pages
 * print, so a step cut later still shows how far the account had grown. Counts and list kinds
 * only: no URL or name.
 */
export function pageGuard(fetch: typeof globalThis.fetch, log: (line: string) => void) {
  const { listPages, tagPages, repositories } = inventoryAssumption;
  // Per repository: two repositories' tag lists may be read side by side.
  const tagPagesNow = new Map<string, number>();
  // The repositories one inventory reads: each inventory reads the registry's catalog first, and
  // inventories run one after another.
  let repositoriesRead = new Set<string>();
  const refuse = (list: string) => {
    log(JSON.stringify({ inventory: "refused", reason: inventoryOutgrown, list }));
    return Promise.reject(new Error(inventoryOutgrown));
  };
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const page = Number(url.searchParams.get("page") ?? "");
    const kind = listKinds.find(([, path]) => path.test(url.pathname))?.[0];
    const listed = kind !== undefined && Number.isInteger(page) && page >= 1;
    if (listed && page > listPages) return refuse(kind);
    if (url.pathname === "/v2/_catalog") repositoriesRead = new Set();
    let tagPage: number | undefined;
    if (url.pathname.endsWith("/tags/list")) {
      // A tag list's first page asks by size only; each later one carries a cursor besides `n`,
      // whatever name the registry's next link gives it.
      const later = [...url.searchParams.keys()].some((name) => name !== "n");
      if (!later) {
        repositoriesRead.add(url.pathname);
        if (repositoriesRead.size > repositories) return refuse("repositories");
      }
      tagPage = later ? (tagPagesNow.get(url.pathname) ?? 0) + 1 : 1;
      tagPagesNow.set(url.pathname, tagPage);
      if (tagPage > tagPages) return refuse("tags");
    }
    const answer = await fetch(input, init);
    if (listed) {
      const body = (await answer
        .clone()
        .json()
        .catch(() => undefined)) as
        | { result?: unknown; result_info?: { total_pages?: unknown } }
        | undefined;
      const total = body?.result_info?.total_pages;
      const rows = Array.isArray(body?.result) ? body.result.length : 0;
      if (typeof total === "number" ? page >= total : rows < 100)
        log(
          JSON.stringify({
            fact: "an inventory list's pages",
            list: kind,
            pages: page,
            allowed: listPages,
          }),
        );
    }
    // A tag list ends on a page with no next link, or on an empty one, which the registry still
    // links on from.
    const emptyTags = async () => {
      const page = (await answer
        .clone()
        .json()
        .catch(() => undefined)) as { tags?: unknown } | undefined;
      return Array.isArray(page?.tags) && page.tags.length === 0;
    };
    if (
      tagPage !== undefined &&
      (!/rel="?next"?/u.test(answer.headers.get("link") ?? "") || (await emptyTags()))
    )
      log(
        JSON.stringify({
          fact: "an inventory list's pages",
          list: "tags",
          pages: tagPage,
          allowed: tagPages,
        }),
      );
    return answer;
  }) as typeof globalThis.fetch;
}

/**
 * The setup rows, then the route's, on one schedule. Only the verdict's rows are returned; steps 6
 * to 9 and the moves print as reports and steps. The exit node is removed from the machine
 * whatever happened, once every check's work has ended.
 */
export async function setUpThenCheck(
  input: SetUpInput,
  route: (needs: readonly string[]) => Schedule,
): Promise<Record<string, CheckOutcome>> {
  const { machine, authority, log } = input;
  const running = new Set<Promise<unknown>>();
  const track = (check: Check): Check => ({
    ...check,
    work: (signal) => {
      const work = check.work(signal);
      running.add(work);
      const done = () => running.delete(work);
      work.then(done, done);
      return work;
    },
  });
  const schedule = [...setupSchedule(input), ...route([setupChecks.reference])].map((step) =>
    "name" in step ? track(step) : step.map(track),
  );
  let results: Record<string, CheckOutcome> = {};
  try {
    results = await runSchedule(schedule, (line) => {
      const { check, result } = JSON.parse(line) as { check: string; result: CheckOutcome };
      const kind = kindOf(check);
      log(JSON.stringify(kind === "check" ? { check, result } : { [kind]: check, result }));
    });
    return Object.fromEntries(Object.entries(results).filter(([name]) => kindOf(name) === "check"));
  } finally {
    // A check past its deadline may still be inside a machine command; the exit goes after it.
    const waited = new AbortController();
    const settled = await Promise.race([
      Promise.allSettled(running).then(() => true),
      pause(settleMs, undefined, { signal: waited.signal }).then(
        () => false,
        () => false,
      ),
    ]);
    waited.abort();
    if (!settled) log(JSON.stringify({ step: "every check's work ended", result: "timed out" }));
    await endOfRun({
      machine,
      authority,
      log,
      agentWasRead: results[setupChecks.firewall] === "passed",
    });
  }
}

/**
 * The end of the run, once every check's work settled: the agent's paths read again, the CA's key
 * gone, and the exit node removed from the machine. `teardownMs` is what the run step's sum allows
 * it; `worst-case.test.ts` measures it against that.
 */
export async function endOfRun({
  machine,
  authority,
  log,
  agentWasRead,
}: {
  readonly machine: Pick<SetUpMachine, "agentPaths" | "exit">;
  readonly authority: Pick<ScratchAuthority, "remove">;
  readonly log: (line: string) => void;
  readonly agentWasRead: boolean;
}) {
  if (agentWasRead) await agentRead(machine, log, "after the checks");
  // A setup that stopped before the certificate was signed still leaves no CA key behind.
  await authority.remove().catch(() => undefined);
  // The removal reads itself back: it fails while any of the container, its state or its network
  // remains, and when the read fails.
  const removed = await machine.exit.remove().then(
    () => true,
    () => false,
  );
  log(JSON.stringify({ exitNodeOnMachine: removed ? "gone" : "not read as gone" }));
}

/** Whether every check passed; a machine Boat doesn't hold throws with a code only. */
export async function exitRun({ origin, key, boat, name, stage, log, idleMs }: ExitRunInput) {
  // The signed envelopes and the sign-in flow go to the scratch stage's own Worker only.
  assertScratchOrigin(origin);
  return aroundSchedule(boat, name, log, (found, capped) => {
    const machine = scratchMachine(boat, found.sandboxId, { echoPort });
    const address = Redacted.make(found.address);
    const client = stageClient(origin, key, { address: Redacted.value(address), port: echoPort });
    return setUpThenCheck(
      { machine, authority: stage.authority, address, echoPort, log, capped },
      (needs) =>
        exitSchedule(
          {
            client,
            machine,
            log,
            sleep: (ms, signal) => pause(ms, undefined, { signal }),
            now: Date.now,
            ...(idleMs === undefined ? {} : { idleMs }),
          },
          needs,
        ),
    );
  });
}

/**
 * exitRun's reads of Boat that no check's deadline holds, around its schedule: this run's machine
 * before it, and whether the run moved Boat's stop time after it, whatever the schedule did.
 * `capped`, setup row 1, reads the stop time the second read compares with. `worst-case.test.ts`
 * measures this with an empty schedule.
 */
export async function aroundSchedule<A>(
  boat: Pick<BoatClient, "findByName" | "networkPolicy" | "read">,
  name: string,
  log: (line: string) => void,
  schedule: (
    found: Awaited<ReturnType<typeof machineBefore>>,
    capped: () => Promise<boolean>,
  ) => Promise<A>,
) {
  const found = await machineBefore(boat, name, log);
  let firstStop: unknown;
  const capped = async () => {
    const record = await boat.read(found.sandboxId);
    firstStop = record?.archiveAfter;
    return lifetimeCapped(record, Date.now());
  };
  try {
    return await schedule(found, capped);
  } finally {
    await stopTimeAfter(boat, found.sandboxId, firstStop, log);
  }
}

/**
 * exitRun's reads of Boat before its schedule: this run's machine by name, then its network
 * policy as a fact. Only the probe's machine is held to the policy; this one's is reported, so a
 * policy Boat has not applied yet shows as itself rather than as a failed setup or route.
 */
async function machineBefore(
  boat: Pick<BoatClient, "findByName" | "networkPolicy">,
  name: string,
  log: (line: string) => void,
) {
  const found = await boat.findByName(name);
  if (!found || !found.address) throw new Error("route_scratch_machine_missing");
  log(JSON.stringify(policyFact(await boat.networkPolicy(found.sandboxId).catch(() => undefined))));
  return found;
}

/** exitRun's read after its schedule: whether the run's own commands moved Boat's stop time. */
async function stopTimeAfter(
  boat: Pick<BoatClient, "read">,
  sandboxId: string,
  firstStop: unknown,
  log: (line: string) => void,
) {
  const last = await boat.read(sandboxId).then(
    (record) => record?.archiveAfter,
    () => undefined,
  );
  log(
    JSON.stringify({
      fact: "Boat's stop time for the machine, since setup",
      moved: stopMoved(firstStop, last),
    }),
  );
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

/** Boat's state as one of two words: whether the machine runs, or is stopped (`archived`) or gone wrong. */
export function machineState(state: unknown) {
  if (typeof state !== "string") return undefined;
  return ["archiving", "archived", "error", "cancelled"].includes(state) ? "stopped" : "running";
}

/**
 * Stage 2's destroy step, as run.ts runs it: the state read first, then operate's destroy with an
 * account made after it, so the teardown's deadline starts there.
 */
export async function exitDestroy({
  exit,
  account,
  stack,
  log,
  now,
}: {
  readonly exit: Pick<
    NonNullable<Awaited<ReturnType<typeof exitStage>>>,
    "reachedByDestroy" | "outside"
  >;
  /** The stage's account with the destroy's deadline, set here once the state read is done. */
  readonly account: (deadline: number) => ScratchAccount;
  readonly stack: OperateDependencies["stack"];
  readonly log: (line: string) => void;
  readonly now?: () => number;
}) {
  await exit.reachedByDestroy(log);
  return operate("test-route-scratch-2", "destroy", {
    account: account((now ?? Date.now)() + teardownBudgetMs),
    stack,
    checks: async () => {
      throw new Error("a destroy runs no checks");
    },
    log,
    outside: exit.outside,
  });
}

/** Whether Boat's stop time moved later between two reads: "unread" when either won't parse. */
export function stopMoved(first: unknown, last: unknown): boolean | "unread" {
  const [from, to] = [timeOf(first), timeOf(last)];
  if (Number.isNaN(from) || Number.isNaN(to)) return "unread";
  return to > from + capSlackMs;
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
export async function exitStage(
  stage: Stage,
  mode: Mode,
  env: NodeJS.ProcessEnv,
  fetch: typeof globalThis.fetch = globalThis.fetch,
  clock: { readonly now: () => number; readonly sleep: (ms: number) => Promise<void> } = {
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  },
) {
  if (stage !== "test-route-scratch-2") return undefined;
  const token = env.BOAT_API_TOKEN;
  if (!token) throw new Error("Missing Boat credential");
  const base = env.RUNNER_TEMP;
  if (!base) throw new Error("route_scratch_runner_temp_missing");
  const name = machineName(env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT);
  const boat = boatClient({
    fetch,
    token: () => token,
    now: clock.now,
    sleep: clock.sleep,
    destroyOnly: mode === "destroy",
  });
  const prepared = mode === "destroy" ? undefined : await prepareExitStage(base);
  /** This run's machine's recorded id, if the create got as far as Boat accepting it. */
  const ownRecord = async () =>
    (await recordedMachines(env.RUNNER_TEMP)).find((machine) => machine.name === name)?.id;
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
    /**
     * Whether the machine was still running when the destroy step reached it, in one fixed word.
     * Prints nothing when Boat holds no machine of this run or the read failed.
     */
    reachedByDestroy: async (log: (line: string) => void) => {
      const state = await (async () => {
        const found = await boat.findByName(name);
        if (found) return (await boat.read(found.sandboxId))?.state;
        // A list that skips stopped machines still leaves this run's recorded id.
        const own = await ownRecord();
        return own ? (await boat.ownMachine(own))?.state : undefined;
      })().then(machineState, () => undefined);
      if (state) log(JSON.stringify({ machineWhenTheDestroyReachedIt: state }));
    },
    // This run's own machine, by name through the label list and by its recorded id: a list that
    // skipped a stopped machine can't read it as gone. The probe's machine is the final sweep's.
    // Every wait is the client's own limit; worst-case.test.ts measures them against the step.
    outside: {
      remains: async () => {
        if (!(await machineGone(boat, name))) return true;
        const own = await ownRecord();
        return own !== undefined && (await boat.ownMachine(own)) !== undefined;
      },
      // At most one delete: this run's machine by name, or by its recorded id when the list
      // doesn't show it. A second machine under the same name is the final sweep's, by id.
      remove: async () => {
        const found = await boat.findByName(name);
        if (found) return boat.remove(found.sandboxId);
        const own = await ownRecord();
        if (own !== undefined && (await boat.ownMachine(own)) !== undefined) await boat.remove(own);
      },
    },
  };
}
