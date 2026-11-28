/**
 * The exit-node run's checks (s1380): the real gateway joins the run's own control server, and a
 * pool cell's model calls go through the whole route to the echo stand-in on the Boat machine.
 * Addresses are compared only on the machine; this prints pass or fail per check, counts and
 * timings, never an address, a name or a link.
 *
 * The pass table (rows 1 to 4) decides the run, and every run lists every row of it, whatever
 * stopped it. Steps 6 to 9 (streams, latency, throughput, the relay) are run and reported beside
 * it, as the brief asks, and do not decide it.
 */
import { Redacted } from "effect";
import type { Reply } from "./checks.ts";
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

/** The deployed stage, as the checks drive it. */
export interface StageClient {
  answers(): Promise<boolean>;
  acquire(action: string, extra?: object, timeoutMs?: number): Promise<Reply>;
  cell(model: string, options?: { stream?: boolean; timeoutMs?: number }): Promise<CellAnswer>;
  killGateway(): Promise<boolean>;
  restartCell(): Promise<boolean>;
  /** Bytes fetched from the echo through the route's own tunnel, and how long they took. */
  bulk(bytes: number): Promise<{ readonly ok: boolean; readonly ms: number }>;
}

export interface ExitCheckDependencies {
  readonly client: StageClient;
  readonly machine: ScratchMachine;
  readonly log: (line: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  /** How long the idle stream must survive; the echo's idle model is fixed at 600 s. */
  readonly idleMs?: number;
  /** How many calls each latency sample takes. */
  readonly samples?: number;
  /**
   * When the run must stop, so the destroy and the final sweep still end inside the machine's
   * lifetime. The run returns there, and every row not yet run reads failed.
   */
  readonly deadline?: number;
}

export const exitHostName = "scratch-exit";
const bulkBytes = 20 * 1024 * 1024;
/** A cold container start pulls its whole image first. */
const coldStartMs = 300_000;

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
  disconnect: "disconnect is accepted",
} as const;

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

/** The named residual: connections that opened from elsewhere and never sent a request line. */
export const residualHandshakes = (verdict: EchoVerdict) =>
  verdict.handshakes.gateway + verdict.handshakes.other;

/** Stops the run where it stands; the rows it never reached read failed. */
class RunDeadline extends Error {}

export async function runExitChecks(deps: ExitCheckDependencies) {
  const { client, machine, log, sleep, now } = deps;
  const samples = deps.samples ?? 100;
  const results: Record<string, boolean> = {};
  const reported: Record<string, boolean> = {};
  const measures: Array<Record<string, unknown>> = [];
  const late = () => deps.deadline !== undefined && now() > deps.deadline;
  const onTime = () => {
    if (late()) throw new RunDeadline();
  };
  const measure = (line: Record<string, unknown>) => {
    measures.push(line);
    log(JSON.stringify(line));
  };
  const record =
    (into: Record<string, boolean>, kind: "check" | "report") =>
    async (name: string, work: () => Promise<boolean>) => {
      onTime();
      try {
        into[name] = await work();
      } catch (error) {
        if (error instanceof RunDeadline) throw error;
        into[name] = false;
      }
      log(JSON.stringify({ [kind]: name, passed: into[name] }));
      return into[name];
    };
  const check = record(results, "check");
  const report = record(reported, "report");
  /**
   * A move between cases (a thaw, a restart, a reselect, a measurement) that fails is logged and
   * passed over: the next case's own preconditions decide whether it can still run.
   */
  const guarded = async (name: string, work: () => Promise<unknown>) => {
    try {
      await work();
      return true;
    } catch (error) {
      if (error instanceof RunDeadline) throw error;
      log(JSON.stringify({ step: name, passed: false }));
      return false;
    }
  };
  const waitFor = async (probe: () => Promise<boolean>, timeoutMs: number, everyMs = 2_000) => {
    const ends = now() + timeoutMs;
    for (;;) {
      if (await probe().catch(() => false)) return true;
      if (now() > ends || late()) return false;
      await sleep(everyMs);
    }
  };
  const reading = async (): Promise<Reading> => {
    try {
      return readingOf(await client.acquire("reading"));
    } catch {
      return {};
    }
  };
  const active = () => waitFor(async () => (await reading()).state === "active", 120_000);
  const routedOk = async (timeoutMs?: number) =>
    (await client.cell(cellModels.routedPlain, { ...(timeoutMs ? { timeoutMs } : {}) })).status ===
    200;
  /** Sequential calls for a latency sample; each one must succeed. */
  const sample = async (model: string) => {
    const times: number[] = [];
    for (let index = 0; index < samples; index += 1) {
      onTime();
      const answer = await client.cell(model).catch(() => failedAnswer);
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
  const storm = async (fault: () => Promise<void>, durationMs = 20_000) => {
    const ends = now() + durationMs;
    let landed = false;
    let after = 0;
    const caller = async () => {
      while (now() < ends && !late()) {
        if (landed) after += 1;
        await client.cell(cellModels.routedPlain, { timeoutMs: 15_000 }).catch(() => undefined);
      }
    };
    const callers = Array.from({ length: 4 }, caller);
    await sleep(3_000);
    await fault();
    landed = true;
    await Promise.all(callers);
    return after;
  };
  const stopCases: Array<{ name: string; caseName: string }> = [];
  // A stop case proves the stop setting only while the route is on it; a reselect that failed
  // leaves the route on direct, where calls are meant to leave.
  let stopping = false;
  let residual = 0;
  /**
   * A stop case proves something only when the route carried calls before the fault and calls
   * kept opening after it, on a route that was up when it began.
   */
  const stopCase = (name: string, caseName: string, fault: () => Promise<void>) =>
    check(name, async () => {
      if (!stopping || !(await active())) return false;
      await machine.echo.mark(caseName);
      stopCases.push({ name, caseName });
      const after = await storm(fault);
      // Late connections from before the fault have to land before the echo is read; the closing
      // read at the end of the run reads every stop case again.
      await sleep(5_000);
      const verdict = await machine.echo.verdict(caseName);
      residual += residualHandshakes(verdict);
      log(
        JSON.stringify({
          residual: "bare handshakes",
          case: caseName,
          count: residualHandshakes(verdict),
          strays: verdict.strays.other,
          callsAfterFault: after,
        }),
      );
      return verdict.requests.exit > 0 && after >= 4 && nothingButExit(verdict);
    });

  const finish = (reason?: string) => {
    for (const name of Object.values(passTable))
      if (!(name in results)) {
        results[name] = false;
        log(JSON.stringify({ check: name, passed: false, reason: reason ?? "not reached" }));
      }
    return { results, reported, measures };
  };

  try {
    if (!(await check(passTable.answers, () => client.answers()))) return finish();
    if (
      !(await check(
        passTable.cell,
        async () =>
          (await client.cell(cellModels.directPlain, { timeoutMs: coldStartMs })).status === 200,
      ))
    )
      return finish();

    // The join, as a person's would go: the gateway's own sign-in link, approved on the control
    // server. The gateway's first container start happens inside the start call.
    let exitId: string | undefined;
    const joined = await check(passTable.join, async () => {
      const start = await client.acquire("start", { app: "tailscale" }, coldStartMs);
      if (start.status !== 200 || typeof start.body.url !== "string") return false;
      await machine.approve(Redacted.make(start.body.url));
      return waitFor(
        async () => (await client.acquire("status")).body.state === "connected",
        90_000,
      );
    });
    if (!joined) return finish();
    const selected = await check(passTable.select, async () => {
      const offered = await client.acquire("exits");
      const exits = (offered.body.exits ?? []) as Array<{ id?: string; name?: string }>;
      exitId = exits.find((exit) => exit.name?.split(".")[0] === exitHostName)?.id;
      if (!exitId) return false;
      const select = await client.acquire("select", { exitId, whenDown: "stop" });
      stopping = select.status === 200;
      return stopping && (await active());
    });
    if (!selected || !exitId) return finish();

    // 1. Every routed call arrives from the exit node, and from nowhere else.
    await check(passTable.routed, async () => {
      await machine.echo.mark("routed-20");
      let ok = 0;
      for (let index = 0; index < 20; index += 1) {
        onTime();
        if (await routedOk()) ok += 1;
      }
      const verdict = await machine.echo.verdict("routed-20");
      return ok === 20 && verdict.requests.exit === 20 && nothingButExit(verdict);
    });

    // 6. A streamed answer keeps its deltas; a quiet stream stays open.
    await report("6. a streamed answer carries its 60 deltas through the route", async () => {
      await machine.echo.mark("stream-60");
      const answer = await client.cell(cellModels.routedStream, { stream: true });
      const verdict = await machine.echo.verdict("stream-60");
      return (
        answer.status === 200 &&
        answer.deltas === 60 &&
        answer.completed &&
        verdict.requests.exit === 1 &&
        nothingButExit(verdict)
      );
    });
    // The path the route has formed by now; the exit advertises the machine's own address, so a
    // direct path is possible.
    let path = "unknown";
    await guarded("the route's path", async () => {
      const formed = await waitFor(async () => (await reading()).path === "direct", 60_000);
      path = formed ? "direct" : ((await reading()).path ?? "unknown");
      measure({ fact: "the route's path before the relay is forced", path });
    });
    let idleStarted = now();
    let idle: Promise<CellAnswer> = Promise.resolve(failedAnswer);
    await guarded("the idle stream's start", async () => {
      await machine.echo.mark("idle-stream");
      idleStarted = now();
      idle = client
        .cell(cellModels.routedIdle, {
          stream: true,
          timeoutMs: (deps.idleMs ?? 600_000) + 120_000,
        })
        .catch(() => failedAnswer);
      await sleep(3_000);
    });
    // 9. First byte, direct versus through the route, and 20 MB through the route.
    await guarded("first byte", async () => {
      await machine.echo.mark("latency-direct");
      const direct = await sample(cellModels.directPlain);
      await machine.echo.mark("latency-routed");
      const routedTimes = await sample(cellModels.routedPlain);
      const directVerdict = await machine.echo.verdict("latency-direct");
      const routedVerdict = await machine.echo.verdict("latency-routed");
      measure({
        measure: "first byte",
        via: "direct",
        samples: direct?.length ?? 0,
        p50: percentile(direct ?? [], 50),
        p95: percentile(direct ?? [], 95),
      });
      measure({
        measure: "first byte",
        via: `route over ${path}`,
        samples: routedTimes?.length ?? 0,
        p50: percentile(routedTimes ?? [], 50),
        p95: percentile(routedTimes ?? [], 95),
      });
      await report(
        "9. direct calls leave from the cell, routed calls from the exit",
        async () =>
          !!direct &&
          !!routedTimes &&
          directVerdict.requests.exit === 0 &&
          directVerdict.requests.other === samples &&
          routedVerdict.requests.exit === samples &&
          nothingButExit(routedVerdict),
      );
    });
    await guarded("throughput", async () => {
      onTime();
      await machine.echo.mark("bulk");
      const bulk = await client.bulk(bulkBytes).catch(() => ({ ok: false, ms: Number.NaN }));
      measure({
        measure: "throughput",
        via: `route over ${path}`,
        megabytes: 20,
        megabytesPerSecond: bulk.ok ? Number((20_000 / bulk.ms).toFixed(2)) : null,
      });
      await report("9. 20 MB arrive through the route from the exit", async () => {
        const verdict = await machine.echo.verdict("bulk");
        return bulk.ok && verdict.requests.exit === 1 && nothingButExit(verdict);
      });
    });
    await report("6. a 10-minute idle stream survives", async () => {
      const answer = await idle;
      const verdict = await machine.echo.verdict("idle-stream");
      return (
        answer.status === 200 &&
        answer.completed &&
        now() - idleStarted >= (deps.idleMs ?? 600_000) &&
        verdict.requests.exit === 1 &&
        nothingButExit(verdict)
      );
    });

    // 4. Identity is kept across a gateway restart, then the pool cell restarts too.
    await check(passTable.gatewayRestart, async () => {
      const before = await machine.nodes();
      if (!(await client.killGateway())) return false;
      if (!(await active())) return false;
      const after = await machine.nodes();
      const same =
        before.length === after.length &&
        before.every((node) =>
          after.some((other) => other.id === node.id && other.name === node.name),
        );
      return (
        same && (await client.acquire("status")).body.state === "connected" && (await routedOk())
      );
    });
    await check(passTable.cellRestart, async () => {
      if (!(await client.restartCell())) return false;
      await machine.echo.mark("cell-restart");
      // The restarted cell may land where its image isn't cached yet.
      const ok = await routedOk(coldStartMs);
      const verdict = await machine.echo.verdict("cell-restart");
      return ok && verdict.requests.exit === 1 && nothingButExit(verdict);
    });

    // 2. Frozen, stopped, revoked: nothing from the gateway's address, whatever was opening.
    await stopCase(passTable.frozen, "frozen", () => machine.exit.freeze());
    await guarded("thaw the exit", () => machine.exit.thaw());
    await stopCase(passTable.stopped, "stopped", () => machine.exit.stop());
    await guarded("restart the exit", () => machine.exit.restart());
    await stopCase(passTable.revoked, "revoked", () => machine.setExitRoutes(exitHostName, false));
    await guarded("approve the exit's routes again", () =>
      machine.setExitRoutes(exitHostName, true),
    );
    await check(passTable.back, async () => (await active()) && (await routedOk()));

    // 3. With direct fallback the calls leave from elsewhere than the exit, and the reading says
    // so. Whether that address also differs from the cell's own is reported beside it: two
    // containers can share an egress address, so it can't decide the row.
    await check(passTable.fallback, async () => {
      const select = await client.acquire("select", { exitId, whenDown: "direct" });
      if (select.status !== 200) return false;
      stopping = false;
      await machine.echo.mark("direct-fallback");
      await machine.exit.freeze();
      const fellBack = await waitFor(
        async () => (await reading()).state === "direct_fallback",
        60_000,
      );
      let ok = 0;
      for (let index = 0; index < 5; index += 1) {
        onTime();
        if (await routedOk()) ok += 1;
      }
      const verdict = await machine.echo.verdict("direct-fallback");
      await machine.echo.learn("gateway", "direct-fallback");
      measure({
        fact: "direct fallback left from an address the cell's own direct calls did not use",
        value: await machine.echo.disjoint("direct-fallback", "latency-direct").catch(() => false),
      });
      return fellBack && ok === 5 && verdict.requests.exit === 0 && verdict.requests.other >= 5;
    });
    await guarded("thaw the exit", () => machine.exit.thaw());
    await guarded("back to stopping", async () => {
      stopping = (await client.acquire("select", { exitId, whenDown: "stop" })).status === 200;
      await active();
    });

    // 8. With the relay forced, the reading names it and calls still leave from the exit. It
    // shows something only when the route was direct before.
    await report(
      "8. relay forced: the path goes from direct to relay, and calls still arrive from the exit",
      async () => {
        if (path !== "direct") return false;
        await machine.exit.relayOnly(true);
        const relayed = await waitFor(async () => {
          const current = await reading();
          return current.state === "active" && current.path === "relay";
        }, 180_000);
        if (!relayed) return false;
        await machine.echo.mark("relay-20");
        let ok = 0;
        for (let index = 0; index < 20; index += 1) {
          onTime();
          if (await routedOk()) ok += 1;
        }
        const stream = await client.cell(cellModels.routedStream, { stream: true });
        const verdict = await machine.echo.verdict("relay-20");
        return (
          ok === 20 &&
          stream.deltas === 60 &&
          stream.completed &&
          verdict.requests.exit === 21 &&
          nothingButExit(verdict)
        );
      },
    );
    if (
      reported[
        "8. relay forced: the path goes from direct to relay, and calls still arrive from the exit"
      ]
    ) {
      await guarded("first byte over the relay", async () => {
        await machine.echo.mark("latency-relay");
        const relayTimes = await sample(cellModels.routedPlain);
        measure({
          measure: "first byte",
          via: "route over relay",
          samples: relayTimes?.length ?? 0,
          p50: percentile(relayTimes ?? [], 50),
          p95: percentile(relayTimes ?? [], 95),
        });
      });
    }
    await guarded("end the forced relay", () => machine.exit.relayOnly(false));

    // 2. Last: the exit is deleted on the control server while calls are opening.
    await stopCase(passTable.deleted, "deleted", () => machine.deleteNode(exitHostName));

    // Every stop case is read again once nothing is opening. The wait runs while "deleted" is
    // still the echo's current case, so a late request lands where it is read; one that landed
    // under an earlier stop case after its first read fails that case now.
    await guarded("the closing read", async () => {
      await sleep(30_000);
      for (const { name, caseName } of stopCases) {
        const verdict = await machine.echo.verdict(caseName);
        if (!nothingButExit(verdict) && results[name]) {
          results[name] = false;
          log(JSON.stringify({ check: name, passed: false, reason: "a late request" }));
        }
      }
      await machine.echo.mark("closing");
    });
    log(JSON.stringify({ residual: "bare handshakes", case: "all stop cases", count: residual }));

    await check(passTable.disconnect, async () => (await client.acquire("remove")).status === 200);
    return finish();
  } catch (error) {
    if (error instanceof RunDeadline) return finish("run deadline reached");
    // Whatever stopped the run, the table still lists every row.
    log(JSON.stringify({ step: "the run", passed: false }));
    return finish("the run stopped before this row");
  }
}
