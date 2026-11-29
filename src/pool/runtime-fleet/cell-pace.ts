import type { HomeDispatchStage } from "../../telemetry/pool-request.ts";
import type { CpuLastMinute } from "../runtime-health.ts";
import type { ReadySignals } from "../runtime-ready-signals.ts";
import { slotKey } from "../runtime-slots/activity.ts";
import type { FleetRow } from "./state.ts";

/**
 * A cell whose node waits longer than this, on average, for its Home's credential is at its edge:
 * the node gave Home 3 s to answer before carry 0827, and a Home that slow on a busy cell crossed
 * that within seconds. Such a cell takes a new call only as one it holds ends.
 */
export const cellDispatchTargetMs = 1_000;
/** A just-ready cell may hold this many calls at first. */
export const slowStartCalls = 3;
/** Its allowance doubles after each of these, up to `slowStartDoublings` times. */
export const slowStartDoublingMs = 10_000;
const slowStartDoublings = 6;
/** The weight of a cell's newest call in its moving average. */
const averageWeight = 0.3;
/**
 * A cell's average halves for each of these without a new call to read: a hold rests on what its
 * Home answered lately, so one whose calls are all long streams can't keep it forever.
 */
export const averageHalfLifeMs = 10_000;
/** A cell holding any call writes one line per this interval. */
export const cellMinuteMs = 60_000;
/** The stages Home itself spends on a call's credential, as the node's dispatch timing names them. */
const homeStages = new Set(["selection", "admission"]);

/** The rule that sets a limited cell's limit: its slow start, or its Home's average. */
export type LimitedBy = "slow_start" | "stop_rule";
interface Bound {
  limit: number;
  by: LimitedBy | null;
}
/** What a cell's latest health read said about its own recent past. */
export interface CellSignals {
  ready?: ReadySignals;
  cpu?: CpuLastMinute;
}
interface Window {
  /** The node's credential requests, and how many it gave up on or saw fail. */
  requests: number;
  timeouts: number;
  errors: number;
  /** Each call's wait as the average reads it, and Home's own part of it. */
  samples: number;
  totalMs: number;
  maxMs: number;
  homeSamples: number;
  homeTotalMs: number;
  homeMaxMs: number;
  /** Calls that found no cell while this one was at its limit, and the rule that held it there. */
  turnedAway: number;
  heldBy?: LimitedBy;
}
interface Pace {
  averageMs?: number;
  sampledAt?: number;
  /** The calls a cell over the target may hold, fixed when a call is placed after it crossed. */
  held?: number;
  /** A hold that ended starts again from its count, doubling as a just-ready cell does. */
  released?: { at: number; from: number };
  window: Window;
  emittedAt?: number;
  ready?: ReadySignals;
  cpu?: CpuLastMinute;
}

const emptyWindow = (): Window => ({
  requests: 0,
  timeouts: 0,
  errors: 0,
  samples: 0,
  totalMs: 0,
  maxMs: 0,
  homeSamples: 0,
  homeTotalMs: 0,
  homeMaxMs: 0,
  turnedAway: 0,
});
/** `from` doubled every `slowStartDoublingMs` since `at`, with no limit after six doublings. */
const doubled = (from: number, elapsedMs: number) => {
  const doublings = Math.floor(Math.max(0, elapsedMs) / slowStartDoublingMs);
  return doublings >= slowStartDoublings ? Number.MAX_SAFE_INTEGER : from * 2 ** doublings;
};

/**
 * How much of the demand each cell is given. A just-ready cell starts small and grows. A cell
 * whose Home slows takes no more calls than it holds, one if Home left a request unanswered, and
 * grows back from that count once its average is under the target again. The averages are per
 * controller isolate, so a restart begins without a hold; the slow start counts from the row.
 */
export class CellPace {
  private paces = new Map<string, Pace>();
  private now: () => number;
  private log: (line: string) => void;
  constructor(now: () => number, log: (line: string) => void = (line) => console.info(line)) {
    this.now = now;
    this.log = log;
  }
  private pace(slotId: string) {
    let pace = this.paces.get(slotId);
    if (!pace) this.paces.set(slotId, (pace = { window: emptyWindow() }));
    return pace;
  }
  private average(pace: Pace | undefined) {
    if (pace?.averageMs === undefined || pace.sampledAt === undefined) return undefined;
    return pace.averageMs * 0.5 ** (Math.max(0, this.now() - pace.sampledAt) / averageHalfLifeMs);
  }
  /**
   * One call's dispatch timing from the cell's answer. The cut is decided on the node's whole wait
   * for its credential, so that is what the average reads, or Home's own time when that is longer.
   * Home's stages come back in its reply: a request it never answered carries only the node's wait.
   */
  observe(slotId: string, stages: readonly HomeDispatchStage[]) {
    const request = stages.find((stage) => stage.stage === "rpop");
    const home = stages.filter((stage) => homeStages.has(stage.stage));
    const homeMs = home.length
      ? home.reduce((sum, stage) => sum + stage.duration_ms, 0)
      : undefined;
    const unanswered = homeMs === undefined && request?.outcome === "timeout";
    if (!request && homeMs === undefined) return;
    const sample = Math.max(request?.duration_ms ?? 0, homeMs ?? 0);
    const pace = this.pace(slotId);
    const window = pace.window;
    if (request) {
      window.requests++;
      if (request.outcome === "timeout") window.timeouts++;
      if (request.outcome === "error") window.errors++;
    }
    if (homeMs !== undefined) {
      window.homeSamples++;
      window.homeTotalMs += homeMs;
      window.homeMaxMs = Math.max(window.homeMaxMs, homeMs);
    }
    const base = this.average(pace);
    pace.averageMs = base === undefined ? sample : base + averageWeight * (sample - base);
    pace.sampledAt = this.now();
    // Home left a request unanswered: the next one could cut the cell, so it holds one call.
    if (unanswered) {
      pace.held = 1;
      pace.released = undefined;
    }
    window.samples++;
    window.totalMs += sample;
    window.maxMs = Math.max(window.maxMs, sample);
  }
  /** What the cell's last health read said about itself, for its next line. */
  signals(slotId: string, read: CellSignals) {
    const pace = this.pace(slotId);
    if (read.ready) pace.ready = read.ready;
    if (read.cpu) pace.cpu = read.cpu;
  }
  /** How many calls the row may hold now. */
  limit(row: FleetRow): number {
    return this.bound(row, false).limit;
  }
  /**
   * The same, for a call being placed: a row over the target is held at what it holds now. Only a
   * placement fixes the hold, never a read from an older snapshot of the rows.
   */
  place(row: FleetRow): number {
    return this.bound(row, true).limit;
  }
  /** The rule holding the row at its limit, or null while it may take another call. */
  limitedBy(row: FleetRow): LimitedBy | null {
    const { limit, by } = this.bound(row, false);
    return by && row.active >= limit ? by : null;
  }
  /** Calls that found no cell: each row they found at its limit counts one, by its rule. */
  turnedAway(rows: Iterable<FleetRow>) {
    for (const row of rows) {
      const by = this.limitedBy(row);
      if (!by) continue;
      const window = this.pace(row.target.slotId).window;
      window.turnedAway++;
      if (window.heldBy !== "stop_rule") window.heldBy = by;
    }
  }
  private bound(row: FleetRow, placing: boolean): Bound {
    const now = this.now();
    const pace = this.paces.get(row.target.slotId);
    const average = this.average(pace);
    const over = average !== undefined && average > cellDispatchTargetMs;
    if (pace && !over && pace.held !== undefined) {
      pace.released = { at: now, from: pace.held };
      pace.held = undefined;
    }
    const ramp = pace?.released
      ? doubled(pace.released.from, now - pace.released.at)
      : Number.MAX_SAFE_INTEGER;
    if (pace && ramp === Number.MAX_SAFE_INTEGER) pace.released = undefined;
    const start = Math.min(this.slowStart(row), ramp);
    const starting: Bound = {
      limit: start,
      by: start === Number.MAX_SAFE_INTEGER ? null : "slow_start",
    };
    if (!pace || !over) return starting;
    const held = pace.held ?? Math.max(1, row.active);
    if (placing && pace.held === undefined) {
      pace.held = held;
      pace.released = undefined;
    }
    return held <= start ? { limit: held, by: "stop_rule" } : starting;
  }
  private slowStart(row: FleetRow) {
    if (row.phase !== "ready" || row.phaseAt === undefined) return Number.MAX_SAFE_INTEGER;
    return doubled(slowStartCalls, this.now() - row.phaseAt);
  }
  /** Writes the row's line once per `cellMinuteMs` while it holds a call or saw one. */
  async minute(row: FleetRow) {
    const pace = row.active > 0 ? this.pace(row.target.slotId) : this.paces.get(row.target.slotId);
    if (!pace) return;
    const now = this.now();
    const quiet = !pace.window.requests && !pace.window.samples && !pace.window.turnedAway;
    if (row.active === 0 && quiet) {
      // An idle cell's next minute opens with its next call, so no line covers the quiet gap.
      pace.emittedAt = undefined;
      return;
    }
    // The first sighting opens the cell's first minute; its line comes when the minute is full.
    if (pace.emittedAt === undefined) {
      pace.emittedAt = now;
      return;
    }
    if (now - pace.emittedAt < cellMinuteMs) return;
    const window = pace.window;
    const limit = this.limit(row);
    const average = this.average(pace);
    pace.emittedAt = now;
    pace.window = emptyWindow();
    this.log(
      "POOL_FLEET_CELL_MINUTE " +
        JSON.stringify({
          cell: (await slotKey(row.target.slotId)).slice(0, 8),
          active: row.active,
          limit: limit === Number.MAX_SAFE_INTEGER ? null : limit,
          heldBy: window.heldBy ?? null,
          turnedAway: window.turnedAway,
          averageMs: average === undefined ? null : Math.round(average),
          waitMeanMs: window.samples ? Math.round(window.totalMs / window.samples) : null,
          waitMaxMs: window.samples ? window.maxMs : null,
          homeMeanMs: window.homeSamples
            ? Math.round(window.homeTotalMs / window.homeSamples)
            : null,
          homeMaxMs: window.homeSamples ? window.homeMaxMs : null,
          requests: window.requests,
          timeouts: window.timeouts,
          errors: window.errors,
          flips: pace.ready?.flips ?? null,
          lapses: pace.ready?.lapses ?? null,
          stalls: pace.ready?.stalls ?? null,
          ...(pace.cpu ? { cpu: pace.cpu } : {}),
        }),
    );
  }
  /** Drops every cell that is no longer in the fleet. */
  retain(slotIds: ReadonlySet<string>) {
    for (const slotId of this.paces.keys()) if (!slotIds.has(slotId)) this.paces.delete(slotId);
  }
}
