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

/** One answer the pool gave a part's read: the query it was for, and the heads it was read at. */
export interface Answer<T> {
  readonly query: SummaryQuery;
  readonly bounds: SummaryBounds;
  readonly value: Result<T>;
  readonly version: string;
}
type Failed = Extract<Result<never>, { ok: false }>;
/**
 * A part's reads: the pool's answers, newest first (figures, or an error that says the figures no
 * longer apply), and why its latest read gave no answer: it did not land, or the pool failed it.
 */
export interface PartReads<T> {
  /** `seq` orders answers across parts: the order they came back in. */
  readonly answers: readonly (Answer<T> & { readonly seq: number })[];
  readonly failure?: { readonly result: Failed; readonly message: string };
}
interface Reads {
  readonly summary: PartReads<PoolUsageSummaryResult>;
  readonly personal: PartReads<PoolPersonalOverviewResult>;
  readonly capacity: PartReads<PoolCapacityHistory>;
  /** Answers received so far. */
  readonly count: number;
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
  summary: { answers: [] },
  personal: { answers: [] },
  capacity: { answers: [] },
  count: 0,
});
/** Enough for queries switched away from and back, and a capacity older than one read. */
const keptAnswers = 6;

/**
 * A part's read came back from the pool. An answer replaces what the part draws; an error that
 * only fails the read leaves it, and says so with the error's own message.
 */
export const received = <P extends Part>(
  parts: SummaryParts,
  part: P,
  answer: Omit<Reads[P]["answers"][number], "seq">,
) => {
  const reads = open(parts);
  const value = answer.value;
  if (!value.ok && !isAnswer(value))
    return seal({
      ...reads,
      [part]: { ...reads[part], failure: { result: value, message: value.message } },
    });
  return seal({
    ...reads,
    count: reads.count + 1,
    [part]: {
      answers: [{ ...answer, seq: reads.count }, ...reads[part].answers].slice(0, keptAnswers),
    },
  });
};
/** A part's read did not land: it was not accepted, or could not be made. */
export const unread = (parts: SummaryParts, part: Part) => {
  const reads = open(parts);
  return seal({
    ...reads,
    [part]: { ...reads[part], failure: { result: failures[part], message: unconfirmed } },
  });
};
/** A part is read again; until it lands or fails, its last failure is not repeated. */
export const reading = (parts: SummaryParts, part: Part) => {
  const reads = open(parts);
  if (reads[part].failure === undefined) return parts;
  return seal({ ...reads, [part]: { answers: reads[part].answers } });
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
/**
 * A member's own usage for a query, read after the summary last answered anything but that they
 * are not a manager: an answer that the figures no longer apply ends what was read before it.
 */
const ownUsage = (parts: Reads, query: SummaryQuery) => {
  const since =
    parts.summary.answers.find((answer) => answer.query === query && !managersOnly(answer.value))
      ?.seq ?? -1;
  return parts.personal.answers.find((answer) => answer.query === query && answer.seq > since);
};
/** The usage a summary answer draws: itself, or for a member, with their own usage once read. */
const usageFrom = (parts: Reads, summary: Reads["summary"]["answers"][number]) => {
  const query = summary.query;
  if (!managersOnly(summary.value)) return { query, summary };
  const personal = ownUsage(parts, query);
  return personal && { query, summary, personal };
};
/**
 * The usage drawn for the query asked for now: the newest of its answers that is complete, a
 * member's own usage included, otherwise the last one for another range or breakdown. What was
 * drawn stays until a newer answer is complete.
 */
const drawnUsage = (parts: Reads, query: SummaryQuery) => {
  const answers = parts.summary.answers;
  return [
    ...answers.filter((answer) => answer.query === query),
    ...answers.filter((answer) => answer.query !== query),
  ]
    .map((answer) => usageFrom(parts, answer))
    .find((usage) => usage !== undefined);
};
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
  const summary = usage?.summary.value ?? first?.value ?? parts.summary.failure?.result;
  if (summary === undefined)
    return { state: undefined, updating: false, by: query.by, member: false, failed: undefined };
  const drawnQuery = usage?.query ?? query;
  const member = managersOnly(summary);
  const personal = member
    ? (usage?.personal?.value ?? ownUsage(parts, query)?.value ?? parts.personal.failure?.result)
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
  const capacity = capacityAnswer?.value ?? parts.capacity.failure?.result;
  // A part drawn from an answer whose latest read failed says so, with that failure's message.
  const notConfirmed = [
    (usage ?? first) !== undefined ? parts.summary.failure : undefined,
    member && usage?.personal !== undefined ? parts.personal.failure : undefined,
    capacityAnswer !== undefined ? parts.capacity.failure : undefined,
  ].find((failure) => failure !== undefined)?.message;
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
    failed: notConfirmed,
  };
}
