import { createHash } from "node:crypto";
import { servedClean, type Attempt } from "./load-call.ts";
import type { JudgedCall, LoadClass } from "./load-classes.ts";

/** The most the cuts of one killed runtime may spread: its streams end together when it goes. */
export const cutWindowMs = 3_000;

/**
 * What an observed restart came to, as a closed word. Only `restart_served` means one runtime went,
 * its cut calls were each served on their one resend, every other call passed, calls went on
 * after the cut, and a runtime that did not exist before answered. It is its own word, never the
 * restart phase's "passed".
 */
export type ObserveWord =
  | "restart_served"
  | "no_runtime_gone"
  | "more_than_one_runtime_gone"
  | "cut_outside_window"
  | "failure_off_gone_runtime"
  | "resend_not_served"
  | "no_calls_after"
  | "no_new_runtime";

export interface ObservedRestart {
  readonly word: ObserveWord;
  /** The wall time of the first cut on the gone runtime, when exactly one went. */
  readonly firstCutAt: number | undefined;
  /** Calls the gone runtime held when its first cut ended. */
  readonly held: number;
  readonly cut: number;
  /** From its first cut's end to its last's. */
  readonly cutSpanMs: number;
  readonly resendServed: number;
  /** Calls that did not pass and were not cuts on the gone runtime within the window. */
  readonly otherFailures: number;
  readonly startedAfter: number;
  readonly passedAfter: number;
  /** From the first cut to the first answer of a runtime no send had reached before it. */
  readonly newRuntimeAfterMs: number | undefined;
  /** The longest time between two sends that ended served, over the whole run. */
  readonly longestGapMs: number;
  /**
   * The gone runtime's boot as the first 12 hex digits of its SHA-256: the boot never leaves the
   * run, but this matches the crash lane's own target, hashed the same way.
   */
  readonly goneBootSha256?: string;
}

/** The calls the driver itself timed as late, before any witness could replace that class. */
export const lateByDriver = (
  calls: readonly { readonly call: number; readonly classes: readonly LoadClass[] }[],
) => new Set(calls.filter((call) => call.classes.includes("delayed")).map((call) => call.call));

/** A call's one resend in observe mode, and whether it was served like any passing send. */
export type Resend = Attempt & { readonly passed: boolean };

const answeredAt = (attempt: Attempt) => attempt.startedAt + (attempt.headersMs ?? 0);
/**
 * A stream that had begun on a runtime and ended before its answer did, cut or closed with the
 * pool's own restart terminal: a refusal is no cut.
 */
const cutOn = (attempt: Attempt) =>
  (attempt.end === "cut" || attempt.poolRestart === true) && attempt.boot !== undefined
    ? attempt.boot
    : undefined;
/** What a cut alone makes a call: failed, and the mock's view that it never sent the end. */
const cutClasses: readonly LoadClass[] = ["failed", "mock_cut"];
const onlyCut = (call: JudgedCall) => call.classes.every((name) => cutClasses.includes(name));
// Loops, not spreads: a long run holds more calls than a call's arguments may.
const least = (values: readonly number[]) => {
  let low = Infinity;
  for (const value of values) low = Math.min(low, value);
  return low;
};

/** Every send of the calls, their observe resends included. */
const sendsOf = (calls: readonly (JudgedCall & { readonly resend?: Resend })[]) =>
  calls.flatMap((call) => [...call.attempts, ...(call.resend ? [call.resend] : [])]);

/**
 * The restart as the calls themselves show it, without a kill time: the runtime whose streams were
 * cut and which answered nothing after its first cut, neither a new send nor a stream it held.
 * Every other call must pass.
 */
export function observedRestart(
  calls: readonly (JudgedCall & { readonly resend?: Resend })[],
  /** Calls the driver itself timed as late, whatever a witness then made of them. */
  late: ReadonlySet<number> = new Set(),
): ObservedRestart {
  const attempts = sendsOf(calls);
  const cutAt = new Map<string, number>();
  for (const call of calls) {
    const first = call.attempts[0]!;
    const boot = cutOn(first);
    if (call.pass || boot === undefined) continue;
    cutAt.set(boot, Math.min(cutAt.get(boot) ?? Infinity, first.endedAt));
  }
  const gone = [...cutAt].filter(
    ([boot, at]) =>
      !attempts.some(
        (attempt) =>
          attempt.boot === boot &&
          ((attempt.startedAt > at && attempt.status !== undefined) ||
            (attempt.endedAt > at && servedClean(attempt))),
      ),
  );
  const longestGapMs = longestGap(calls);
  const empty = {
    firstCutAt: undefined,
    held: 0,
    cut: 0,
    cutSpanMs: 0,
    resendServed: 0,
    otherFailures: calls.filter((call) => !call.pass).length,
    startedAfter: 0,
    passedAfter: 0,
    newRuntimeAfterMs: undefined,
    longestGapMs,
  };
  if (gone.length === 0) return { word: "no_runtime_gone", ...empty };
  if (gone.length > 1) return { word: "more_than_one_runtime_gone", ...empty };
  const [boot, firstCutAt] = gone[0]!;
  const onGone = (call: JudgedCall) => !call.pass && cutOn(call.attempts[0]!) === boot;
  const cuts = calls.filter(onGone);
  let lastCutAt = firstCutAt;
  for (const call of cuts) lastCutAt = Math.max(lastCutAt, call.attempts[0]!.endedAt);
  const cutSpanMs = lastCutAt - firstCutAt;
  const inWindow = (call: JudgedCall) => call.attempts[0]!.endedAt - firstCutAt <= cutWindowMs;
  // A cut call that was also late, or that a witness disputes, is a failure of its own.
  const otherFailures = calls.filter(
    (call) =>
      !call.pass && !(onGone(call) && inWindow(call) && onlyCut(call) && !late.has(call.call)),
  ).length;
  const held = attempts.filter(
    (attempt) =>
      attempt.boot === boot && attempt.startedAt <= firstCutAt && firstCutAt <= attempt.endedAt,
  ).length;
  const resendServed = cuts.filter(
    (call) => call.resend?.passed === true && call.resend.boot !== boot,
  ).length;
  const before = new Set(
    attempts.filter((attempt) => attempt.startedAt <= firstCutAt).map((attempt) => attempt.boot),
  );
  const fresh = attempts
    .filter((attempt) => attempt.boot && !before.has(attempt.boot) && attempt.status !== undefined)
    .map(answeredAt);
  const after = calls.filter((call) => call.startedAt > firstCutAt);
  const facts = {
    goneBootSha256: createHash("sha256").update(boot).digest("hex").slice(0, 12),
    firstCutAt,
    held,
    cut: cuts.length,
    cutSpanMs,
    resendServed,
    otherFailures,
    startedAfter: after.length,
    passedAfter: after.filter((call) => call.pass).length,
    newRuntimeAfterMs: fresh.length ? least(fresh) - firstCutAt : undefined,
    longestGapMs,
  };
  const word: ObserveWord =
    cutSpanMs > cutWindowMs
      ? "cut_outside_window"
      : otherFailures > 0
        ? "failure_off_gone_runtime"
        : resendServed < cuts.length
          ? "resend_not_served"
          : facts.startedAfter === 0
            ? "no_calls_after"
            : facts.newRuntimeAfterMs === undefined
              ? "no_new_runtime"
              : "restart_served";
  return { word, ...facts };
}

/** The observed restart's public line: counts and times, no boot, request id or trace id. */
export function observeLine(observed: ObservedRestart) {
  const at =
    observed.firstCutAt === undefined ? "none" : new Date(observed.firstCutAt).toISOString();
  return `load observe verdict=${observed.word} first_cut_at=${at} held=${observed.held} cut=${observed.cut} cut_span_ms=${observed.cutSpanMs} resend_served=${observed.resendServed} other_failures=${observed.otherFailures} started_after=${observed.startedAfter} passed_after=${observed.passedAfter} new_runtime_after_ms=${observed.newRuntimeAfterMs ?? "none"} longest_gap_ms=${observed.longestGapMs} gone_boot_sha256=${observed.goneBootSha256 ?? "none"}`;
}

/**
 * The longest time in which no send ended served, from the run's first send to its last end: an
 * outage at the start or the end counts, and a run that served nothing is one gap.
 */
export function longestGap(calls: readonly (JudgedCall & { readonly resend?: Resend })[]) {
  const sends = sendsOf(calls);
  if (!sends.length) return 0;
  let start = Infinity;
  let end = -Infinity;
  for (const send of sends) {
    start = Math.min(start, send.startedAt);
    end = Math.max(end, send.endedAt);
  }
  const served = sends
    .filter(servedClean)
    .map((attempt) => attempt.endedAt)
    .sort((x, y) => x - y);
  let gap = 0;
  let last = start;
  for (const at of [...served, end]) {
    gap = Math.max(gap, at - last);
    last = at;
  }
  return gap;
}

export interface CountedMinute {
  readonly minute: number;
  readonly started: number;
  readonly passed: number;
  readonly retried: number;
  readonly delayed: number;
  readonly failed: number;
}

/** A run that counted instead of stopping: what it saw per minute from its first call's start. */
export interface CountedRun {
  readonly minutes: readonly CountedMinute[];
  readonly retried: number;
  /** Retried calls whose last send passed, by how many sends they took. */
  readonly passedLaterBySends: Readonly<Record<number, number>>;
  readonly longestGapMs: number;
}

export function countedRun(calls: readonly JudgedCall[]): CountedRun {
  const start = least(calls.map((call) => call.startedAt));
  const minutes = new Map<
    number,
    { started: number; passed: number; retried: number; delayed: number; failed: number }
  >();
  const passedLaterBySends: Record<number, number> = {};
  let retried = 0;
  for (const call of calls) {
    const minute = Math.floor((call.startedAt - start) / 60_000);
    const counts = minutes.get(minute) ?? {
      started: 0,
      passed: 0,
      retried: 0,
      delayed: 0,
      failed: 0,
    };
    counts.started += 1;
    if (call.pass) counts.passed += 1;
    if (call.classes.includes("retried")) {
      counts.retried += 1;
      retried += 1;
      if (servedClean(call.attempts.at(-1)!))
        passedLaterBySends[call.attempts.length] =
          (passedLaterBySends[call.attempts.length] ?? 0) + 1;
    }
    if (call.classes.includes("delayed")) counts.delayed += 1;
    if (call.classes.includes("failed")) counts.failed += 1;
    minutes.set(minute, counts);
  }
  return {
    minutes: [...minutes]
      .sort(([a], [b]) => a - b)
      .map(([minute, counts]) => ({ minute, ...counts })),
    retried,
    passedLaterBySends,
    longestGapMs: longestGap(calls),
  };
}

/** A counted run's public lines: a line per minute, then the retries and the longest gap. */
export function countedLines(counted: CountedRun) {
  const sends = Object.entries(counted.passedLaterBySends)
    .map(([count, calls]) => `${count}:${calls}`)
    .join(",");
  return [
    ...counted.minutes.map(
      (minute) =>
        `load counted minute=${minute.minute} started=${minute.started} passed=${minute.passed} retried=${minute.retried} delayed=${minute.delayed} failed=${minute.failed}`,
    ),
    `load counted retried=${counted.retried} passed_later_by_sends=${sends || "none"} longest_gap_ms=${counted.longestGapMs}`,
  ];
}
