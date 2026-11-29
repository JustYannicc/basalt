import type { PoolCapacityHistory } from "../capacity-contract.ts";
import type { Result } from "../index.ts";
import type { PoolPersonalOverviewResult } from "../overview-contract.ts";
import type { PoolUsageSummaryResult } from "../usage-overview-contract.ts";
import type { PoolApi } from "./api.ts";
import { managersOnly } from "./overview-data.ts";
import { isAnswer } from "./read-answer.ts";
import { unconfirmed } from "./pool-view-controller.ts";
import { combinable, withRequests } from "./summary-snapshot.ts";
import type { Breakdown, SummaryBounds } from "./summary-model.ts";

export interface SummaryState {
  readonly summary?: Result<PoolUsageSummaryResult>;
  readonly capacity?: Result<PoolCapacityHistory>;
  /** Only someone the summary refuses as a non-manager gets their own usage instead. */
  readonly personal?: Result<PoolPersonalOverviewResult>;
  /** Capacity and usage end at the same instant, so one verdict can rest on both. */
  readonly coherent: boolean;
  /** The exact bounds this answer was asked for; account reads pin to them. */
  readonly bounds?: SummaryBounds;
}

/** What the summary and capacity reads are for: one api, range key and breakdown. */
export interface SummaryQuery {
  readonly api: PoolApi;
  readonly key: string;
  readonly by: Breakdown;
}
const sameRange = (a: SummaryQuery, b: SummaryQuery) => a.api === b.api && a.key === b.key;
const sameQuery = (a: SummaryQuery, b: SummaryQuery) => sameRange(a, b) && a.by === b.by;

type Failed = Extract<Result<never>, { ok: false }>;
/** Why a unit's latest read gave no answer, and what it says; it stands until one does. */
interface Failure {
  readonly result: Failed;
  readonly message: string;
}
/** The usage one load drew: its summary and, for a member, their own usage. */
interface Usage {
  readonly query: SummaryQuery;
  readonly bounds: SummaryBounds;
  readonly summary: Result<PoolUsageSummaryResult>;
  readonly personal?: Result<PoolPersonalOverviewResult>;
  /** The heads capacity must have been read at: a member's own usage's, or the summary's. */
  readonly version: string;
}
interface Capacity {
  readonly query: SummaryQuery;
  readonly value: Result<PoolCapacityHistory>;
  readonly version: string;
}
/**
 * Two units, each one answer and no history. Usage decides the layout; capacity stands beside it
 * only when both were read under the same members and accounts.
 */
interface Reads {
  /** What the usage unit draws. */
  readonly usage?: Usage;
  /** A member's refusal from the load still reading their own usage; drawn once it has it. */
  readonly refusal?: Usage;
  readonly usageFailure?: Failure;
  /** What the capacity unit draws. */
  readonly capacity?: Capacity;
  /** A capacity read under other members or accounts than the usage drawn, until usage has them. */
  readonly waiting?: Capacity;
  readonly capacityFailure?: Failure;
}
declare const sealed: unique symbol;
/**
 * Everything the summary controller writes. What the page draws is never written: it follows from
 * this alone, through `summaryShown`. Only this module reads it.
 */
export type SummaryParts = { readonly [sealed]: Reads };
const open = (parts: SummaryParts) => parts as unknown as Reads;
const seal = (reads: Reads) => reads as unknown as SummaryParts;

export const noParts = seal({});

const failures = {
  summary: {
    ok: false,
    error: "backend_unavailable",
    message: "Usage could not be read. Try again.",
  },
  personal: {
    ok: false,
    error: "backend_unavailable",
    message: "Your usage could not be read. Try again.",
  },
  capacity: {
    ok: false,
    error: "backend_unavailable",
    message: "Capacity could not be read. Try again.",
  },
} as const;
/** Capacity beside a usage read that failed: none will follow it. */
const capacityUnread = {
  ok: false,
  error: "backend_unavailable",
  message: "Limits couldn't be read just now.",
} as const;

/** A waiting capacity read under the drawn usage's members and accounts takes its place. */
const settle = (reads: Reads): Reads => {
  const { usage, waiting } = reads;
  if (usage === undefined || waiting === undefined) return reads;
  if (!sameRange(waiting.query, usage.query) || !combinable(usage.version, waiting.version))
    return reads;
  return { ...reads, capacity: waiting, waiting: undefined };
};
const failed = (value: Result<unknown>): value is Failed => !value.ok && !isAnswer(value);

/**
 * The summary answered a load. Figures or an error that answers it are drawn at once. A member's
 * refusal waits for their own usage, except over a manager's figures: a change of access is drawn
 * at once, and nothing read under the earlier role is kept to come back.
 */
export const summaryAnswered = (
  parts: SummaryParts,
  answer: Omit<Usage, "personal" | "summary"> & { readonly summary: Usage["summary"] },
) => {
  const reads = open(parts);
  const value = answer.summary;
  if (failed(value))
    return seal({ ...reads, usageFailure: { result: value, message: value.message } });
  if (!managersOnly(value))
    return seal(settle({ ...reads, usage: answer, refusal: undefined, usageFailure: undefined }));
  const demoted = reads.usage !== undefined && !managersOnly(reads.usage.summary);
  return seal(
    settle({
      ...reads,
      refusal: answer,
      usageFailure: undefined,
      ...(demoted ? { usage: answer, capacity: undefined, waiting: undefined } : {}),
    }),
  );
};
/** A member's own usage answered the load whose refusal waits for it. */
export const personalAnswered = (
  parts: SummaryParts,
  answer: {
    readonly query: SummaryQuery;
    readonly value: NonNullable<Usage["personal"]>;
    readonly version: string;
  },
) => {
  const reads = open(parts);
  if (failed(answer.value))
    return seal({
      ...reads,
      usageFailure: { result: answer.value, message: answer.value.message },
    });
  const refusal = reads.refusal;
  if (refusal === undefined || !sameQuery(refusal.query, answer.query)) return parts;
  const usage = { ...refusal, personal: answer.value, version: answer.version };
  return seal(settle({ ...reads, usage, refusal: undefined, usageFailure: undefined }));
};
/** Capacity answered: drawn when it agrees with the usage drawn, else waiting for it. */
export const capacityAnswered = (parts: SummaryParts, answer: Capacity) => {
  const reads = open(parts);
  if (failed(answer.value))
    return seal({
      ...reads,
      capacityFailure: { result: answer.value, message: answer.value.message },
    });
  const usage = reads.usage;
  const fits =
    usage === undefined ||
    (sameRange(answer.query, usage.query) && combinable(usage.version, answer.version));
  return seal(
    fits
      ? { ...reads, capacity: answer, waiting: undefined, capacityFailure: undefined }
      : { ...reads, waiting: answer, capacityFailure: undefined },
  );
};
/** A read did not land: it was not accepted, or could not be made. */
export const unread = (parts: SummaryParts, part: "summary" | "personal" | "capacity") => {
  const reads = open(parts);
  const failure = { result: failures[part], message: unconfirmed };
  return seal(
    part === "capacity"
      ? { ...reads, capacityFailure: failure }
      : { ...reads, usageFailure: failure },
  );
};

/** The heads of the usage drawn, which capacity must match. */
export const besideVersion = (parts: SummaryParts) => open(parts).usage?.version;
/** The heads of the newest capacity read, drawn or waiting. */
export const capacityVersion = (parts: SummaryParts) => {
  const reads = open(parts);
  return (reads.waiting ?? reads.capacity)?.version;
};
/** The usage unit's latest read gave no answer: catching capacity up to it would only repeat it. */
export const usageFailing = (parts: SummaryParts) => open(parts).usageFailure !== undefined;
/** Whether the person is known to manage the pool: the summary last answered with figures. */
export const manages = (parts: SummaryParts) => {
  const reads = open(parts);
  return reads.refusal === undefined && reads.usage?.summary.ok === true;
};

/**
 * What the page draws, from the controller's reads alone. Each unit draws its one answer; while
 * its latest read gave no answer it says so, with that failure's message, or shows the failure
 * when nothing is drawn. A new range or breakdown is drawn once its usage answered, a member's own
 * usage included. Capacity stands beside the usage only when both were read for the same range
 * under the same members and accounts, and only on a manager's page.
 */
export function summaryShown(
  query: SummaryQuery,
  sealedParts: SummaryParts,
  pending: object | undefined,
) {
  const reads = open(sealedParts);
  const usage = reads.usage ?? reads.refusal;
  const summary = usage?.summary ?? reads.usageFailure?.result;
  if (summary === undefined)
    return { state: undefined, updating: false, by: query.by, member: false, failed: undefined };
  const member = managersOnly(summary);
  const own = reads.usage?.personal;
  const personal = member ? (own ?? reads.usageFailure?.result) : undefined;
  const drawn = usage === undefined ? undefined : reads.capacity;
  const beside =
    !member &&
    usage !== undefined &&
    drawn !== undefined &&
    sameRange(drawn.query, usage.query) &&
    combinable(usage.version, drawn.version)
      ? drawn
      : undefined;
  const capacity = member
    ? undefined
    : (beside?.value ?? reads.capacityFailure?.result ?? (summary.ok ? undefined : capacityUnread));
  // Something is drawn for usage: a manager's summary, or a member's own usage.
  const usageMarked = usage !== undefined && (!member || own !== undefined);
  const notConfirmed =
    (usageMarked ? reads.usageFailure?.message : undefined) ??
    (beside !== undefined ? reads.capacityFailure?.message : undefined);
  const bounds = usage?.bounds;
  const state: SummaryState = {
    summary,
    personal,
    bounds,
    capacity:
      capacity?.ok && summary.ok
        ? { ok: true, value: withRequests(capacity.value, summary.value) }
        : capacity,
    coherent:
      bounds !== undefined &&
      summary.ok &&
      summary.value.from === bounds.from &&
      summary.value.to === bounds.to &&
      capacity?.ok === true &&
      capacity.value.to === Date.parse(bounds.to) &&
      beside?.version === usage?.version,
  };
  return {
    state,
    // Drawn for another range or breakdown while that one's read is due, not once it failed.
    updating:
      pending !== undefined ||
      (usage !== undefined && !sameQuery(usage.query, query) && reads.usageFailure === undefined),
    by: usage?.query.by ?? query.by,
    member,
    failed: notConfirmed,
  };
}
