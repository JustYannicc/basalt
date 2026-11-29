import type { PoolCapacityHistory } from "../capacity-contract.ts";
import type { Result } from "../index.ts";
import type { PoolPersonalOverviewResult } from "../overview-contract.ts";
import type { PoolUsageSummaryResult } from "../usage-overview-contract.ts";
import type { PoolApi } from "./api.ts";
import { managersOnly } from "./overview-data.ts";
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

/** One answer the pool gave a part's read: the query it was for, and the heads it was read at. */
export interface Answer<T> {
  readonly query: SummaryQuery;
  readonly bounds: SummaryBounds;
  readonly value: Result<T>;
  readonly version: string;
}
/** A part's reads: the pool's answers, newest first, and whether its latest read did not land. */
export interface PartReads<T> {
  readonly answers: readonly Answer<T>[];
  readonly unread: boolean;
}
interface Reads {
  readonly summary: PartReads<PoolUsageSummaryResult>;
  readonly personal: PartReads<PoolPersonalOverviewResult>;
  readonly capacity: PartReads<PoolCapacityHistory>;
}
declare const sealed: unique symbol;
/**
 * Everything the summary controller writes. What the page draws is never written: it follows from
 * this alone, through `summaryShown`. Only this module can read it, so nothing else can draw a
 * part another way.
 */
export type SummaryParts = { readonly [sealed]: Reads };
export type Part = keyof Reads;
const open = (parts: SummaryParts) => parts as unknown as Reads;
const seal = (reads: Reads) => reads as unknown as SummaryParts;

export const noParts = seal({
  summary: { answers: [], unread: false },
  personal: { answers: [], unread: false },
  capacity: { answers: [], unread: false },
});
/** Enough for queries switched away from and back, and a capacity older than one read. */
const keptAnswers = 6;

/** The pool answered a part's read. */
export const answered = <P extends Part>(
  parts: SummaryParts,
  part: P,
  answer: Reads[P]["answers"][number],
) => {
  const reads = open(parts);
  return seal({
    ...reads,
    [part]: { answers: [answer, ...reads[part].answers].slice(0, keptAnswers), unread: false },
  });
};
/** A part's read did not land: it was not accepted, or could not be made. */
export const unread = (parts: SummaryParts, part: Part) => {
  const reads = open(parts);
  return seal({ ...reads, [part]: { ...reads[part], unread: true } });
};
/** A part is read again; until it lands or fails, its last failure is not repeated. */
export const reading = (parts: SummaryParts, part: Part) => {
  const reads = open(parts);
  return reads[part].unread ? seal({ ...reads, [part]: { ...reads[part], unread: false } }) : parts;
};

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

const answerFor = <T>(reads: PartReads<T>, query: SummaryQuery) =>
  reads.answers.find((answer) => answer.query === query);
/** A query's usage once it is read: its summary and, for a member, their own usage. */
const usageOf = (parts: Reads, query: SummaryQuery) => {
  const summary = answerFor(parts.summary, query);
  if (summary === undefined) return undefined;
  if (!managersOnly(summary.value)) return { query, summary };
  const personal = answerFor(parts.personal, query);
  return personal && { query, summary, personal };
};
/**
 * The usage drawn for the query asked for now: its own once it is read, otherwise the last one that
 * was read for another range or breakdown, which stays until the new one replaces it.
 */
const drawnUsage = (parts: Reads, query: SummaryQuery) =>
  usageOf(parts, query) ??
  parts.summary.answers.map((answer) => usageOf(parts, answer.query)).find(Boolean);
/** The heads the usage beside capacity was read at: a member's own usage, or the summary. */
export const besideVersion = (parts: SummaryParts, query: SummaryQuery) => {
  const usage = drawnUsage(open(parts), query);
  return usage?.personal?.version ?? usage?.summary.version;
};
/** The newest capacity the pool answered for this range, drawn or not. */
export const newestCapacity = (parts: SummaryParts, query: SummaryQuery) =>
  open(parts).capacity.answers.find(
    (answer) => answer.query.api === query.api && answer.query.key === query.key,
  );

/**
 * What the page draws, from the controller's reads alone. Each part keeps what it last drew until a
 * read of it lands; a part whose latest read did not land says so whatever the other reads did:
 * drawn from an earlier read it is marked as not confirmed, and with nothing drawn it shows its own
 * failure. Capacity stands beside the usage only when both were read under the same members and
 * accounts: the newest capacity that was, else none.
 */
export function summaryShown(
  query: SummaryQuery,
  sealedParts: SummaryParts,
  pending: object | undefined,
) {
  const parts = open(sealedParts);
  const usage = drawnUsage(parts, query);
  // Nothing read yet for any query: the current query's parts as far as they go.
  const first = usage === undefined ? answerFor(parts.summary, query) : undefined;
  const summary =
    usage?.summary.value ?? first?.value ?? (parts.summary.unread ? failures.summary : undefined);
  if (summary === undefined)
    return { state: undefined, updating: false, by: query.by, member: false, failed: undefined };
  const drawnQuery = usage?.query ?? query;
  const member = managersOnly(summary);
  const personal = member
    ? (usage?.personal?.value ??
      answerFor(parts.personal, query)?.value ??
      (parts.personal.unread ? failures.personal : undefined))
    : undefined;
  const bounds = (usage?.summary ?? first)?.bounds;
  const beside = usage?.personal?.version ?? usage?.summary.version ?? first?.version;
  const candidates = parts.capacity.answers.filter(
    (answer) =>
      answer.query.api === drawnQuery.api &&
      answer.query.key === drawnQuery.key &&
      combinable(beside, answer.version),
  );
  const capacityAnswer = candidates[0];
  const capacity = capacityAnswer?.value ?? (parts.capacity.unread ? failures.capacity : undefined);
  const notConfirmed =
    (parts.summary.unread && (usage ?? first) !== undefined) ||
    (member && parts.personal.unread && usage?.personal !== undefined) ||
    (parts.capacity.unread && capacityAnswer !== undefined);
  const versions = [usage?.summary.version, usage?.personal?.version, capacityAnswer?.version];
  const state: SummaryState = {
    summary,
    personal,
    bounds,
    capacity:
      capacity?.ok && summary.ok
        ? { ok: true, value: withRequests(capacity.value, summary.value) }
        : capacity,
    coherent:
      usage !== undefined &&
      bounds !== undefined &&
      summary.ok &&
      summary.value.from === bounds.from &&
      summary.value.to === bounds.to &&
      capacity?.ok === true &&
      capacity.value.to === Date.parse(bounds.to) &&
      new Set(versions.filter((version) => version !== undefined)).size === 1,
  };
  return {
    state,
    updating: drawnQuery !== query || pending !== undefined,
    by: drawnQuery.by,
    member,
    failed: notConfirmed ? unconfirmed : undefined,
  };
}
