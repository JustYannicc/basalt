/**
 * The stage-1 checks against a deployed scratch stage. They drive the real receiver, gateway object
 * and pool route peer over the public workers.dev origin, signed with the run's own key, and report
 * one closed word per check: no reading, link, name or address reaches the log.
 */
import { randomBytes } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { signEnvelope } from "../../src/pool/token.ts";
import { harnessPurpose, scratchAccount, scratchOwner, scratchRoute } from "./identity.ts";
import { echoes, echoTunnel, tunnel } from "./tunnel.ts";

export interface CheckOptions {
  readonly origin: string;
  readonly key: string;
  /** How long an open tunnel sits idle before it must still carry bytes. */
  readonly idleMs: number;
}

export const defaultIdleMs = 600_000;

/** "not run": a check it needs did not pass, so this one would only repeat that failure. */
export type CheckOutcome = "passed" | "failed" | "timed out" | "not run";
export interface Check {
  readonly name: string;
  /** Past it the check reads "timed out", whatever it was doing is ended, and the run goes on. */
  readonly deadlineMs: number;
  readonly needs?: readonly string[];
  readonly work: (signal: AbortSignal) => Promise<boolean>;
}
/** Steps run in order; the checks of one step run side by side. */
export type Schedule = ReadonlyArray<Check | readonly Check[]>;

const steps = (schedule: Schedule) => schedule.map((step) => ("name" in step ? [step] : step));

/** The longest a schedule can run: each step's longest deadline, summed. */
export const worstCaseMs = (schedule: Schedule) =>
  steps(schedule).reduce((sum, step) => sum + Math.max(...step.map((c) => c.deadlineMs)), 0);

async function within({ deadlineMs, work }: Check): Promise<CheckOutcome> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<CheckOutcome>((resolve) => {
    timer = setTimeout(() => resolve("timed out"), deadlineMs);
  });
  try {
    return await Promise.race([
      work(controller.signal).then(
        (ok): CheckOutcome => (ok ? "passed" : "failed"),
        (): CheckOutcome => "failed",
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
    // Whatever the check left open, a socket or a pause, ends with it, at its deadline too.
    controller.abort();
  }
}

export async function runSchedule(schedule: Schedule, log: (line: string) => void) {
  const results: Record<string, CheckOutcome> = {};
  const one = async (check: Check) => {
    results[check.name] = (check.needs ?? []).every((need) => results[need] === "passed")
      ? await within(check)
      : "not run";
    log(JSON.stringify({ check: check.name, result: results[check.name] }));
  };
  for (const step of steps(schedule)) await Promise.all(step.map(one));
  return results;
}

export type Reply = { status: number; body: Record<string, unknown> };
const routed = (reply: Reply) =>
  (reply.body.reading as { state?: string } | undefined)?.state === "active";
const bounded = (signal: AbortSignal, ms: number) =>
  AbortSignal.any([signal, AbortSignal.timeout(ms)]);

const answers = "the stage answers";
const linkIssued = "sign-in link issued";
const signedIn = "sign-in completes";
const routedExit = "exit selected and routed";

/** The checks call only the scratch stage's own Worker, nothing else on workers.dev or beyond. */
export function assertScratchOrigin(origin: string) {
  const target = new URL(origin);
  if (
    !/^basalt-route-scratch-[12]-pool\.[a-z0-9-]+\.workers\.dev$/u.test(target.hostname) ||
    target.protocol !== "https:" ||
    target.port ||
    target.username ||
    target.password ||
    target.pathname !== "/"
  )
    throw new Error("Refusing a target outside the scratch stage");
}

/** The stage's two signed doors: route acquisitions as the tools service, and the harness paths. */
export function scratchClient(origin: string, key: string) {
  async function acquire(
    signal: AbortSignal,
    action: string,
    extra: object = {},
    timeoutMs = 60_000,
  ): Promise<Reply> {
    const at = Date.now();
    const person = ["start", "status", "cancel"].includes(action)
      ? { owner: scratchOwner }
      : scratchAccount;
    const claims = {
      routeId: scratchRoute,
      at,
      expiresAt: at + 25_000,
      action,
      ...person,
      ...extra,
    };
    const response = await fetch(`${origin}/route/v1/acquisitions`, {
      method: "POST",
      body: JSON.stringify({ envelope: await signEnvelope(key, "sbra1", claims) }),
      signal: bounded(signal, timeoutMs),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }
  async function harness(path: string, scheme: "ws" | "http" = "ws") {
    const at = Date.now();
    const auth = await signEnvelope(key, harnessPurpose, { at, expiresAt: at + 25_000 });
    return `${origin.replace(/^https?/u, scheme === "ws" ? "wss" : "https")}${path}?auth=${encodeURIComponent(auth)}`;
  }
  return { acquire, harness };
}

export function stageSchedule({ origin, key, idleMs }: CheckOptions): Schedule {
  assertScratchOrigin(origin);
  const { acquire, harness } = scratchClient(origin, key);

  return [
    {
      name: answers,
      // A healthy edge serves a new workers.dev script seconds after its upload; past 90 s the red
      // is account or edge setup, which more tries would not change.
      deadlineMs: 90_000,
      work: async (signal) => {
        while (!signal.aborted) {
          const response = await fetch(`${origin}/route/v1/acquisitions`, {
            method: "POST",
            body: "{}",
            signal: bounded(signal, 10_000),
          }).catch(() => undefined);
          const body = (await response?.json().catch(() => undefined)) as
            | { error?: string }
            | undefined;
          if (response?.status === 400 && body?.error === "bad_request") return true;
          await pause(2_000, undefined, { signal }).catch(() => {});
        }
        return false;
      },
    },
    {
      name: linkIssued,
      // The gateway's first start has 30 s (runtime.ts); the rest is its login and the round trips.
      deadlineMs: 60_000,
      needs: [answers],
      work: async (signal) => {
        const start = await acquire(signal, "start", { app: "tailscale" });
        return start.status === 200 && typeof start.body.url === "string";
      },
    },
    {
      name: signedIn,
      // The stand-in approves 5 s after its login; the gateway's login alarm polls every 2 s.
      deadlineMs: 60_000,
      needs: [linkIssued],
      work: async (signal) => {
        while (!signal.aborted) {
          const status = await acquire(signal, "status");
          if (status.body.state === "connected") return true;
          if (status.body.state !== "waiting") return false;
          await pause(2_000, undefined, { signal }).catch(() => {});
        }
        return false;
      },
    },
    {
      name: routedExit,
      deadlineMs: 30_000,
      needs: [signedIn],
      work: async (signal) => {
        const select = await acquire(signal, "select", { exitId: "n1", whenDown: "stop" });
        const reading = await acquire(signal, "reading");
        return select.status === 200 && routed(select) && routed(reading);
      },
    },
    {
      name: "exits listed",
      deadlineMs: 20_000,
      needs: [signedIn],
      work: async (signal) => {
        const exits = await acquire(signal, "exits");
        return exits.status === 200 && Array.isArray(exits.body.exits);
      },
    },
    // The transfer runs inside the idle tunnel's wait, each on its own tunnel, so an idle limit
    // still sees a connection that carried nothing for the whole wait.
    [
      {
        name: "50 MB both ways, byte-exact",
        // The bad case is about 4 min: 64 KiB of credit per round trip from the runner to the EU
        // object. Past 6 min it is a stall, not slowness.
        deadlineMs: 360_000,
        needs: [routedExit],
        work: async (signal) =>
          echoes(await harness(`/peer/${scratchRoute}`), randomBytes(50 * 1024 * 1024), signal),
      },
      {
        name: "an idle tunnel still carries bytes",
        deadlineMs: idleMs + 60_000,
        needs: [routedExit],
        work: async (signal) => {
          const t = await echoTunnel(await harness(`/peer/${scratchRoute}`), signal);
          await pause(idleMs, undefined, { signal });
          const probe = randomBytes(1024);
          await t.write(probe);
          const echoed = Buffer.compare(await t.read(1024), probe) === 0;
          t.fin();
          return echoed;
        },
      },
    ],
    {
      name: "a restart keeps the identity, with no new approval",
      // The replacement container has the same 30 s start as the first.
      deadlineMs: 90_000,
      needs: [routedExit],
      work: async (signal) => {
        const kill = await fetch(await harness("/kill", "http"), {
          signal: bounded(signal, 60_000),
        });
        await kill.body?.cancel();
        const reading = await acquire(signal, "reading");
        const status = await acquire(signal, "status");
        return kill.ok && routed(reading) && status.body.state === "connected";
      },
    },
    {
      name: "an unassigned route is refused with 1008",
      deadlineMs: 20_000,
      needs: [answers],
      work: async (signal) => {
        const stranger = tunnel(await harness(`/peer/rt_${"z".repeat(26)}`), signal);
        return (await stranger.closed).code === 1008;
      },
    },
    {
      name: "a pool without the class is refused with 1013",
      deadlineMs: 20_000,
      needs: [answers],
      work: async (signal) => {
        const bare = tunnel(await harness(`/bare/${scratchRoute}`), signal);
        return (await bare.closed).code === 1013;
      },
    },
    {
      name: "disconnect is accepted",
      deadlineMs: 20_000,
      needs: [linkIssued],
      work: async (signal) => (await acquire(signal, "remove")).status === 200,
    },
  ];
}

export const runChecks = (options: CheckOptions, log: (line: string) => void = console.log) =>
  runSchedule(stageSchedule(options), log);
