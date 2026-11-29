/**
 * The exit-node run's checks (s1380): the real gateway joins the run's own control server, and a
 * pool cell's model calls go through the whole route to the echo stand-in on the Boat machine.
 * Addresses are compared only on the machine; this prints one closed word per check, counts and
 * timings, never an address, a name or a link.
 *
 * Everything is a check on half S's schedule (checks.ts): each ends by its own deadline, and one
 * whose prerequisite did not pass reads "not run". The pass table (rows 1 to 4) decides the run.
 * Steps 6 to 9 (reports) and the moves between cases are scheduled the same way but stay out of
 * the verdict; a failed move shows as "not run" on the rows behind it.
 */
import { Redacted } from "effect";
import type { Check, Reply, Schedule } from "./checks.ts";
import { cellModels } from "./cell.ts";
import type { EchoVerdict, ScratchMachine } from "./machine/admin.ts";

/** One model call through the pool cell, as the checks see it. */
export interface CellAnswer {
  readonly status: number;
  /** Until the first body byte, from the call's start. */
  readonly firstByteMs: number;
  /** Streamed answers only: the deltas that arrived, and whether the stream ended properly. */
  readonly deltas: number;
  readonly completed: boolean;
}

/** Every call ends when its check's signal does, or at its own timeout. */
export interface CallOptions {
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
}

/** The deployed stage, as the checks drive it. */
export interface StageClient {
  answers(signal: AbortSignal): Promise<boolean>;
  acquire(signal: AbortSignal, action: string, extra?: object, timeoutMs?: number): Promise<Reply>;
  cell(model: string, options: CallOptions & { readonly stream?: boolean }): Promise<CellAnswer>;
  killGateway(signal: AbortSignal): Promise<boolean>;
  restartCell(signal: AbortSignal): Promise<boolean>;
  /** Bytes fetched from the echo through the route's own tunnel, and how long they took. */
  bulk(bytes: number, signal: AbortSignal): Promise<{ readonly ok: boolean; readonly ms: number }>;
}

export interface ExitCheckDependencies {
  readonly client: StageClient;
  readonly machine: ScratchMachine;
  readonly log: (line: string) => void;
  /** Rejects when the signal aborts, so a check past its deadline stops waiting. */
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly now: () => number;
  /** How long the idle stream must survive; the echo's idle model is fixed at 600 s. */
  readonly idleMs?: number;
  /** How many calls each latency sample takes. */
  readonly samples?: number;
}

export const exitHostName = "scratch-exit";
const bulkBytes = 20 * 1024 * 1024;
/** A cold container start pulls its whole image first. */
const coldStartMs = 210_000;

/** The pass table, rows 1 to 4, with what they need first. Every run lists every row. */
export const passTable = {
  answers: "the stage answers",
  cell: "the pool cell starts and answers a direct call",
  join: "the gateway joins through its sign-in link, approved on the control server",
  select: "the exit node is offered and selected",
  routed: "1. 20 of 20 routed calls arrive from the exit node",
  gatewayRestart: "4. a gateway restart keeps its identity, with no new approval",
  cellRestart: "4. a pool cell restart routes through the exit again",
  frozen: "2. frozen exit: no request reaches the echo from anywhere else",
  stopped: "2. stopped exit: no request reaches the echo from anywhere else",
  revoked: "2. revoked exit routes: no request reaches the echo from anywhere else",
  back: "the route comes back after each stop case",
  fallback: "3. direct fallback: calls leave from elsewhere than the exit, and the reading says so",
  deleted: "2. exit deleted on the control server: no request reaches the echo from anywhere else",
  closing:
    "2. the closing read: no request from elsewhere reached any stop case after its first read",
  disconnect: "disconnect is accepted",
} as const;

/** Steps 6 to 9: run and reported beside the table, never deciding it. */
export const reports = {
  stream: "6. a streamed answer carries its 60 deltas through the route",
  idle: "6. a 10-minute idle stream survives",
  firstByte: "9. direct calls leave from the cell, routed calls from the exit",
  bulk: "9. 20 MB arrive through the route from the exit",
  relay:
    "8. relay forced: the path goes from direct to relay, and calls still arrive from the exit",
} as const;

/** The moves between cases: never deciding, but the rows that need one read "not run" if it failed. */
export const moves = {
  path: "the route forms a direct path",
  thawFrozen: "thaw the exit after the frozen case",
  restartStopped: "start the exit again after the stopped case",
  approveRoutes: "approve the exit's routes again after the revoked case",
  thawFallback: "thaw the exit after the fallback",
  stopAgain: "select the exit again with stop when down",
  endRelay: "end the forced relay",
} as const;

const named = (names: Record<string, string>) => new Set(Object.values(names));
const reportNames = named(reports);
const moveNames = named(moves);
/** How a result prints: verdict rows as checks, steps 6 to 9 as reports, moves as steps. */
export const kindOf = (name: string) =>
  reportNames.has(name) ? "report" : moveNames.has(name) ? "step" : "check";

type Reading = { state?: string; path?: string };
const readingOf = (reply: Reply) => (reply.body.reading ?? {}) as Reading;
const failedAnswer: CellAnswer = {
  status: 0,
  firstByteMs: Number.NaN,
  deltas: 0,
  completed: false,
};

export function percentile(values: readonly number[], p: number) {
  if (!values.length) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

/** Nothing reached the echo from anywhere but the exit: the hard pass of every stop case. */
export const nothingButExit = (verdict: EchoVerdict) =>
  verdict.requests.gateway === 0 && verdict.requests.other === 0 && verdict.strays.gateway === 0;

/** What a stop case holds from anywhere but the exit; the closing read compares it with the first. */
const fromElsewhere = (verdict: EchoVerdict) =>
  verdict.requests.gateway + verdict.requests.other + verdict.strays.gateway;

/** The named residual: connections that opened from elsewhere and never sent a request line. */
export const residualHandshakes = (verdict: EchoVerdict) =>
  verdict.handshakes.gateway + verdict.handshakes.other;

/**
 * Checks that share one step but take turns: each starts when the one before it ended (in any
 * outcome, at its deadline at the latest) and its deadline counts the turns before it, so the step
 * still ends by its longest deadline. The first waits on `after`, which settles within `afterMs`.
 * Only for checks that need nothing of each other.
 */
export function inTurn(
  after: Promise<unknown>,
  afterMs: number,
  checks: readonly Check[],
): Check[] {
  let previous = after;
  let elapsed = afterMs;
  return checks.map((check) => {
    const turn = previous;
    let done!: () => void;
    previous = new Promise<void>((resolve) => (done = resolve));
    elapsed += check.deadlineMs;
    return {
      ...check,
      deadlineMs: elapsed,
      work: async (signal) => {
        signal.addEventListener("abort", done, { once: true });
        try {
          // Resolves, never rejects: a rejection left behind by the race would go unhandled.
          await Promise.race([
            turn,
            new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            ),
          ]);
          signal.throwIfAborted();
          return await check.work(signal);
        } finally {
          done();
        }
      },
    };
  });
}

/**
 * The route checks after the setup. `needs` are the setup rows the first check waits on. Each
 * deadline is the longest a healthy stage takes plus its margin; past it the check is a stall.
 */
export function exitSchedule(deps: ExitCheckDependencies, needs: readonly string[]): Schedule {
  const { client, machine, log, sleep, now } = deps;
  const samples = deps.samples ?? 100;
  const idleMs = deps.idleMs ?? 600_000;
  const measure = (line: Record<string, unknown>) => log(JSON.stringify(line));
  const waitFor = async (
    signal: AbortSignal,
    probe: () => Promise<boolean>,
    timeoutMs: number,
    everyMs = 2_000,
  ) => {
    const ends = now() + timeoutMs;
    for (;;) {
      if (await probe().catch(() => false)) return true;
      if (now() > ends) return false;
      await sleep(everyMs, signal);
    }
  };
  const reading = async (signal: AbortSignal): Promise<Reading> => {
    try {
      return readingOf(await client.acquire(signal, "reading"));
    } catch {
      return {};
    }
  };
  const active = (signal: AbortSignal, timeoutMs = 60_000) =>
    waitFor(signal, async () => (await reading(signal)).state === "active", timeoutMs);
  const routedOk = async (signal: AbortSignal, timeoutMs?: number) =>
    (await client.cell(cellModels.routedPlain, { signal, ...(timeoutMs ? { timeoutMs } : {}) }))
      .status === 200;
  const routedCalls = async (signal: AbortSignal, count: number) => {
    let ok = 0;
    for (let index = 0; index < count; index += 1)
      if (await routedOk(signal).catch(() => false)) ok += 1;
    return ok;
  };
  /** Sequential calls for a latency sample; each one must succeed. */
  const sample = async (signal: AbortSignal, model: string) => {
    const times: number[] = [];
    for (let index = 0; index < samples; index += 1) {
      const answer = await client.cell(model, { signal }).catch(() => failedAnswer);
      if (answer.status !== 200) return undefined;
      times.push(answer.firstByteMs);
    }
    return times;
  };
  /**
   * Calls keep opening from four callers while the fault lands three seconds in, so the gateway's
   * check races connections at every stage of opening. Returns how many calls started after the
   * fault had landed.
   */
  const storm = async (signal: AbortSignal, fault: () => Promise<void>, durationMs = 20_000) => {
    const ends = now() + durationMs;
    let landed = false;
    let after = 0;
    const caller = async () => {
      while (now() < ends && !signal.aborted) {
        if (landed) after += 1;
        await client
          .cell(cellModels.routedPlain, { signal, timeoutMs: 15_000 })
          .catch(() => undefined);
      }
    };
    const callers = Array.from({ length: 4 }, caller);
    await sleep(3_000, signal);
    await fault();
    landed = true;
    await Promise.all(callers);
    return after;
  };
  /** Each stop case's first reading of requests from elsewhere, for the closing read. */
  const stopCases = new Map<string, number>();
  let residual = 0;
  const up = [passTable.cell, passTable.select];
  /**
   * A stop case proves something only when the route carried calls before the fault and calls
   * kept opening after it, on a route that was up when it began. `needs` names the move that put
   * the exit back after the case before it.
   */
  const stopCase = (
    name: string,
    caseName: string,
    fault: () => Promise<void>,
    after: readonly string[] = [],
  ): Check => ({
    name,
    // Up to a minute for the route, 20 s of calls plus one call's 15 s, the 5 s settle, the read.
    deadlineMs: 120_000,
    needs: [...up, ...after],
    work: async (signal) => {
      if (!(await active(signal))) return false;
      await machine.echo.mark(caseName);
      const calledAfter = await storm(signal, fault);
      // Late connections from before the fault have to land before the echo is read; the closing
      // read reads every stop case again.
      await sleep(5_000, signal);
      const verdict = await machine.echo.verdict(caseName);
      stopCases.set(caseName, fromElsewhere(verdict));
      residual += residualHandshakes(verdict);
      measure({
        residual: "bare handshakes",
        case: caseName,
        count: residualHandshakes(verdict),
        strays: verdict.strays.other,
        callsAfterFault: calledAfter,
      });
      return verdict.requests.exit > 0 && calledAfter >= 4 && nothingButExit(verdict);
    },
  });
  /** A move needs the move before it, so every row behind a failed one reads "not run". */
  const move = (
    name: string,
    deadlineMs: number,
    work: () => Promise<unknown>,
    after: readonly string[] = [],
  ): Check => ({
    name,
    deadlineMs,
    needs: [...up, ...after],
    work: async () => {
      await work();
      return true;
    },
  });

  let exitId: string | undefined;
  let path = "unknown";
  let sent!: () => void;
  const idleSent = new Promise<void>((resolve) => (sent = resolve));

  return [
    {
      name: passTable.answers,
      deadlineMs: 90_000,
      needs,
      work: (signal) => client.answers(signal),
    },
    // The cell's cold start and the gateway's join need nothing of each other.
    [
      {
        name: passTable.cell,
        deadlineMs: coldStartMs + 30_000,
        needs: [passTable.answers],
        work: async (signal) =>
          (await client.cell(cellModels.directPlain, { signal, timeoutMs: coldStartMs })).status ===
          200,
      },
      {
        // The join, as a person's would go: the gateway's own sign-in link, approved on the
        // control server. The gateway's first container start happens inside the start call.
        name: passTable.join,
        deadlineMs: 180_000,
        needs: [passTable.answers],
        work: async (signal) => {
          const start = await client.acquire(signal, "start", { app: "tailscale" }, 90_000);
          if (start.status !== 200 || typeof start.body.url !== "string") return false;
          await machine.approve(Redacted.make(start.body.url));
          return waitFor(
            signal,
            async () => (await client.acquire(signal, "status")).body.state === "connected",
            60_000,
          );
        },
      },
    ],
    {
      name: passTable.select,
      deadlineMs: 90_000,
      needs: [passTable.join],
      work: async (signal) => {
        const offered = await client.acquire(signal, "exits");
        const exits = (offered.body.exits ?? []) as Array<{ id?: string; name?: string }>;
        exitId = exits.find((exit) => exit.name?.split(".")[0] === exitHostName)?.id;
        if (!exitId) return false;
        const select = await client.acquire(signal, "select", { exitId, whenDown: "stop" });
        return select.status === 200 && (await active(signal));
      },
    },
    // The idle stream holds one connection for 10 minutes; what doesn't disturb the route runs
    // inside that window, in turn, each under its own echo case once the stream's request landed.
    [
      {
        name: reports.idle,
        deadlineMs: idleMs + 120_000,
        needs: up,
        work: async (signal) => {
          let started = now();
          let answer: Promise<CellAnswer>;
          try {
            await machine.echo.mark("idle-stream");
            started = now();
            answer = client
              .cell(cellModels.routedIdle, { signal, stream: true, timeoutMs: idleMs + 90_000 })
              .catch(() => failedAnswer);
            await sleep(3_000, signal);
          } finally {
            sent();
          }
          const idle = await answer;
          const verdict = await machine.echo.verdict("idle-stream");
          return (
            idle.status === 200 &&
            idle.completed &&
            now() - started >= idleMs &&
            verdict.requests.exit === 1 &&
            nothingButExit(verdict)
          );
        },
      },
      // The idle row marks its case (one machine command, 75 s at most) and waits 3 s first.
      ...inTurn(idleSent, 78_000, [
        {
          // 1. Every routed call arrives from the exit node, and from nowhere else.
          name: passTable.routed,
          deadlineMs: 90_000,
          needs: up,
          work: async (signal) => {
            await machine.echo.mark("routed-20");
            const ok = await routedCalls(signal, 20);
            const verdict = await machine.echo.verdict("routed-20");
            return ok === 20 && verdict.requests.exit === 20 && nothingButExit(verdict);
          },
        },
        {
          // The echo sends 60 deltas a few hundred milliseconds apart.
          name: reports.stream,
          deadlineMs: 90_000,
          needs: up,
          work: async (signal) => {
            await machine.echo.mark("stream-60");
            const answer = await client.cell(cellModels.routedStream, { signal, stream: true });
            const verdict = await machine.echo.verdict("stream-60");
            return (
              answer.status === 200 &&
              answer.deltas === 60 &&
              answer.completed &&
              verdict.requests.exit === 1 &&
              nothingButExit(verdict)
            );
          },
        },
        {
          // The exit advertises the machine's own address, so a direct path is possible.
          name: moves.path,
          deadlineMs: 60_000,
          needs: up,
          work: async (signal) => {
            const formed = await waitFor(
              signal,
              async () => (await reading(signal)).path === "direct",
              45_000,
            );
            // The stage's own schema keeps the path closed; the log holds it to the same words.
            const read = formed ? "direct" : (await reading(signal)).path;
            path = read === "direct" || read === "relay" ? read : "unknown";
            measure({ fact: "the route's path before the relay is forced", path });
            return formed;
          },
        },
        {
          // 9. First byte, direct versus through the route.
          name: reports.firstByte,
          deadlineMs: 240_000,
          needs: up,
          work: async (signal) => {
            await machine.echo.mark("latency-direct");
            const direct = await sample(signal, cellModels.directPlain);
            await machine.echo.mark("latency-routed");
            const routedTimes = await sample(signal, cellModels.routedPlain);
            const directVerdict = await machine.echo.verdict("latency-direct");
            const routedVerdict = await machine.echo.verdict("latency-routed");
            for (const [via, times] of [
              ["direct", direct],
              [`route over ${path}`, routedTimes],
            ] as const)
              measure({
                measure: "first byte",
                via,
                samples: times?.length ?? 0,
                p50: percentile(times ?? [], 50),
                p95: percentile(times ?? [], 95),
              });
            return (
              !!direct &&
              !!routedTimes &&
              directVerdict.requests.exit === 0 &&
              directVerdict.requests.other === samples &&
              routedVerdict.requests.exit === samples &&
              nothingButExit(routedVerdict)
            );
          },
        },
        {
          name: reports.bulk,
          deadlineMs: 120_000,
          needs: up,
          work: async (signal) => {
            await machine.echo.mark("bulk");
            const bulk = await client
              .bulk(bulkBytes, signal)
              .catch(() => ({ ok: false, ms: Number.NaN }));
            measure({
              measure: "throughput",
              via: `route over ${path}`,
              megabytes: 20,
              megabytesPerSecond: bulk.ok ? Number((20_000 / bulk.ms).toFixed(2)) : null,
            });
            const verdict = await machine.echo.verdict("bulk");
            return bulk.ok && verdict.requests.exit === 1 && nothingButExit(verdict);
          },
        },
      ]),
    ],
    {
      // 4. Identity is kept across a gateway restart, then the pool cell restarts too.
      name: passTable.gatewayRestart,
      deadlineMs: 150_000,
      needs: up,
      work: async (signal) => {
        const before = await machine.nodes();
        if (!(await client.killGateway(signal))) return false;
        if (!(await active(signal, 90_000))) return false;
        const after = await machine.nodes();
        const same =
          before.length === after.length &&
          before.every((node) =>
            after.some((other) => other.id === node.id && other.name === node.name),
          );
        return (
          same &&
          (await client.acquire(signal, "status")).body.state === "connected" &&
          (await routedOk(signal))
        );
      },
    },
    {
      name: passTable.cellRestart,
      deadlineMs: coldStartMs + 30_000,
      needs: up,
      work: async (signal) => {
        if (!(await client.restartCell(signal))) return false;
        await machine.echo.mark("cell-restart");
        // The restarted cell may land where its image isn't cached yet.
        const ok = await routedOk(signal, coldStartMs);
        const verdict = await machine.echo.verdict("cell-restart");
        return ok && verdict.requests.exit === 1 && nothingButExit(verdict);
      },
    },
    // 2. Frozen, stopped, revoked: nothing from the gateway's address, whatever was opening.
    stopCase(passTable.frozen, "frozen", () => machine.exit.freeze()),
    move(moves.thawFrozen, 45_000, () => machine.exit.thaw()),
    stopCase(passTable.stopped, "stopped", () => machine.exit.stop(), [moves.thawFrozen]),
    move(moves.restartStopped, 90_000, () => machine.exit.restart(), [moves.thawFrozen]),
    stopCase(passTable.revoked, "revoked", () => machine.setExitRoutes(exitHostName, false), [
      moves.restartStopped,
    ]),
    move(moves.approveRoutes, 45_000, () => machine.setExitRoutes(exitHostName, true), [
      moves.restartStopped,
    ]),
    {
      name: passTable.back,
      deadlineMs: 75_000,
      needs: [...up, moves.approveRoutes],
      work: async (signal) => (await active(signal)) && (await routedOk(signal)),
    },
    {
      // 3. With direct fallback the calls leave from elsewhere than the exit, and the reading says
      // so. Whether that address also differs from the cell's own is reported beside it: two
      // containers can share an egress address, so it can't decide the row.
      name: passTable.fallback,
      deadlineMs: 120_000,
      // The exit has to be back from the stop cases before it can be frozen for the fallback.
      needs: [...up, moves.approveRoutes],
      work: async (signal) => {
        const select = await client.acquire(signal, "select", { exitId, whenDown: "direct" });
        if (select.status !== 200) return false;
        await machine.echo.mark("direct-fallback");
        await machine.exit.freeze();
        const fellBack = await waitFor(
          signal,
          async () => (await reading(signal)).state === "direct_fallback",
          60_000,
        );
        const ok = await routedCalls(signal, 5);
        const verdict = await machine.echo.verdict("direct-fallback");
        await machine.echo.learn("gateway", "direct-fallback");
        measure({
          fact: "direct fallback left from an address the cell's own direct calls did not use",
          value: await machine.echo
            .disjoint("direct-fallback", "latency-direct")
            .catch(() => false),
        });
        return fellBack && ok === 5 && verdict.requests.exit === 0 && verdict.requests.other >= 5;
      },
    },
    move(moves.thawFallback, 45_000, () => machine.exit.thaw(), [moves.approveRoutes]),
    {
      name: moves.stopAgain,
      deadlineMs: 90_000,
      needs: [...up, moves.thawFallback],
      work: async (signal) =>
        (await client.acquire(signal, "select", { exitId, whenDown: "stop" })).status === 200 &&
        (await active(signal)),
    },
    {
      // 8. With the relay forced, the reading names it and calls still leave from the exit. It
      // shows something only when the route was direct before.
      name: reports.relay,
      deadlineMs: 240_000,
      needs: [...up, moves.path, moves.thawFallback, moves.stopAgain],
      work: async (signal) => {
        await machine.exit.relayOnly(true);
        const relayed = await waitFor(
          signal,
          async () => {
            const current = await reading(signal);
            return current.state === "active" && current.path === "relay";
          },
          150_000,
        );
        if (!relayed) return false;
        await machine.echo.mark("relay-20");
        const ok = await routedCalls(signal, 20);
        const stream = await client.cell(cellModels.routedStream, { signal, stream: true });
        const verdict = await machine.echo.verdict("relay-20");
        return (
          ok === 20 &&
          stream.deltas === 60 &&
          stream.completed &&
          verdict.requests.exit === 21 &&
          nothingButExit(verdict)
        );
      },
    },
    move(moves.endRelay, 45_000, () => machine.exit.relayOnly(false)),
    // 2. Last: the exit is deleted on the control server while calls are opening.
    stopCase(passTable.deleted, "deleted", () => machine.deleteNode(exitHostName), [
      moves.stopAgain,
    ]),
    {
      // Every stop case read once is read again when nothing is opening. The wait runs while
      // "deleted" is still the echo's current case, so a late request lands where it is read. A
      // case that failed on its own fails only its own row; this row fails on what came later.
      name: passTable.closing,
      deadlineMs: 60_000,
      needs: up,
      work: async (signal) => {
        await sleep(30_000, signal);
        let clean = stopCases.size > 0;
        for (const [caseName, first] of stopCases)
          if (fromElsewhere(await machine.echo.verdict(caseName)) > first) clean = false;
        await machine.echo.mark("closing");
        measure({ residual: "bare handshakes", case: "all stop cases", count: residual });
        return clean;
      },
    },
    {
      name: passTable.disconnect,
      deadlineMs: 30_000,
      needs: [passTable.join],
      work: async (signal) => (await client.acquire(signal, "remove")).status === 200,
    },
  ];
}
