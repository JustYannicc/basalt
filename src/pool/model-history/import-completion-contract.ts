import { digest } from "../backend-users.ts";
import { counter, historyObject, invalidHistory, timestamp } from "./record.ts";

export const historyImportCompletionPath = "/model-history/import-completion";
export interface ImportCompletionSelection {
  pool: string;
  source: string;
  frozenFrom: string;
  frozenTo: string;
  afterSourceId: string;
  upperSourceId: string;
  manifestDigest: string;
  accountMappingDigest: string;
  idsDigest: string;
  verifiedRows: string;
}
export type CompletionTerms = Omit<ImportCompletionSelection, "pool" | "source">;
/** Where the certificate, its progress and the rows are stored: digests of the pool and source. */
export interface CompletionScope {
  pool: string;
  source: string;
}
export const completionHash = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function completionTerms(value: Record<string, unknown>): CompletionTerms {
  const after = counter(value.afterSourceId),
    upper = counter(value.upperSourceId),
    rows = counter(value.verifiedRows);
  if (
    after === null ||
    upper === null ||
    rows === null ||
    BigInt(upper) <= BigInt(after) ||
    BigInt(rows) < 1n ||
    !completionHash(value.manifestDigest) ||
    !completionHash(value.accountMappingDigest) ||
    !completionHash(value.idsDigest)
  )
    return invalidHistory();
  const frozenFrom = timestamp(value.frozenFrom),
    frozenTo = timestamp(value.frozenTo);
  if (frozenFrom > frozenTo) return invalidHistory();
  return {
    frozenFrom,
    frozenTo,
    afterSourceId: after,
    upperSourceId: upper,
    verifiedRows: rows,
    manifestDigest: value.manifestDigest,
    accountMappingDigest: value.accountMappingDigest,
    idsDigest: value.idsDigest,
  };
}
export function importCompletionSelection(raw: unknown): ImportCompletionSelection {
  const value = historyObject(raw);
  if (
    typeof value.pool !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9:_-]{0,511}$/.test(value.pool) ||
    typeof value.source !== "string" ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.source)
  )
    return invalidHistory();
  return { pool: value.pool, source: value.source, ...completionTerms(value) };
}

/**
 * The production-ops lane's request: the saved selection with the pool and source replaced by
 * their stored scope. A workflow input is printed in its run's public log, so the pool's id never
 * is one. Only these keys, each a count, digest or timestamp: no row content, no account.
 */
export interface ImportCompletionRequest extends CompletionTerms {
  poolScope: string;
  sourceScope: string;
}
const importCompletionRequestKeys = [
  "poolScope",
  "sourceScope",
  "frozenFrom",
  "frozenTo",
  "afterSourceId",
  "upperSourceId",
  "verifiedRows",
  "manifestDigest",
  "accountMappingDigest",
  "idsDigest",
] as const;
export function importCompletionRequest(raw: unknown): ImportCompletionRequest {
  const value = historyObject(raw);
  const keys = Object.keys(value);
  if (
    keys.length !== importCompletionRequestKeys.length ||
    !keys.every((key) => (importCompletionRequestKeys as readonly string[]).includes(key)) ||
    typeof value.poolScope !== "string" ||
    !/^[a-f0-9]{16}$/.test(value.poolScope) ||
    !completionHash(value.sourceScope) ||
    // Counts arrive as text, exactly as the saved selection holds them.
    ![value.afterSourceId, value.upperSourceId, value.verifiedRows].every(
      (count) => typeof count === "string",
    )
  )
    return invalidHistory();
  return { poolScope: value.poolScope, sourceScope: value.sourceScope, ...completionTerms(value) };
}
export async function importCompletionScope(
  selection: Pick<ImportCompletionSelection, "pool" | "source">,
) {
  return {
    pool: (await digest(selection.pool)).slice(0, 16),
    source: await digest(JSON.stringify(["usage-import-v1", selection.pool, selection.source])),
  };
}

const differenceFields = [
  "verifiedRows",
  "idsDigest",
  "frozenFrom",
  "frozenTo",
  "afterSourceId",
  "upperSourceId",
  "planDigest",
  "reconciledRanges",
] as const;
export interface CompletionDifference {
  field: (typeof differenceFields)[number];
  comparison: "equal" | "greater-than" | "at-most" | "at-least";
  expected: string | null;
  observed: string | null;
}
/**
 * A closed diagnostic vocabulary keeps backend text and connection details out of operator errors:
 * a field name, a comparison, and counts, digests or timestamps.
 */
export function completionDifferences(raw: unknown): CompletionDifference[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 16) return invalidHistory();
  const scalar = (v: unknown): v is string | null =>
    v === null ||
    (typeof v === "string" && /^(?:[a-f0-9]{64}|[0-9]{1,20}|[0-9TZ:.+-]{20,30})$/.test(v));
  return raw.map((entry) => {
    const item = historyObject(entry);
    const field = differenceFields.find((name) => name === item.field);
    const comparison = (["equal", "greater-than", "at-most", "at-least"] as const).find(
      (name) => name === item.comparison,
    );
    if (!field || !comparison || !scalar(item.expected) || !scalar(item.observed))
      return invalidHistory();
    return { field, comparison, expected: item.expected, observed: item.observed };
  });
}
const stopCauses = ["timeout", "database", "decode", "other"] as const;
const stopTimeouts = [
  "total_deadline",
  "statement_timeout",
  "lock_timeout",
  "query_timeout",
  "connect_timeout",
  "cancelled",
] as const;
const stopPhases = ["request", "reconcile", "plan", "apply", "readback", "verify"] as const;
/** Where a call ended and why, in fixed words: what an unanswerable call and a refusal say. */
export interface CompletionStop {
  cause?: (typeof stopCauses)[number];
  timeout?: (typeof stopTimeouts)[number];
  sqlStateClass?: string;
  phase?: (typeof stopPhases)[number];
  elapsedMs?: number;
}
/** Only the fields this vocabulary knows, each in its own shape; anything else is dropped. */
export function completionStop(raw: unknown): CompletionStop {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const value = raw as Record<string, unknown>;
  const cause = stopCauses.find((word) => word === value.cause);
  const timeout = stopTimeouts.find((word) => word === value.timeout);
  const phase = stopPhases.find((word) => word === value.phase);
  const elapsed = value.elapsedMs;
  return {
    ...(cause ? { cause } : {}),
    ...(timeout ? { timeout } : {}),
    ...(typeof value.sqlStateClass === "string" && /^[0-9A-Z]{2}$/.test(value.sqlStateClass)
      ? { sqlStateClass: value.sqlStateClass }
      : {}),
    ...(phase ? { phase } : {}),
    ...(typeof elapsed === "number" &&
    Number.isSafeInteger(elapsed) &&
    elapsed >= 0 &&
    elapsed <= 3_600_000
      ? { elapsedMs: elapsed }
      : {}),
  };
}
export const completionStopText = (stop: CompletionStop) =>
  [
    stop.cause && `cause ${stop.cause}`,
    stop.timeout && `timeout ${stop.timeout}`,
    stop.sqlStateClass && `SQL state class ${stop.sqlStateClass}`,
    stop.phase && `in ${stop.phase}`,
    stop.elapsedMs !== undefined && `after ${stop.elapsedMs} ms`,
  ]
    .filter(Boolean)
    .join(", ");
export const completionDifferenceText = (differences: readonly CompletionDifference[]) =>
  differences
    .map(
      (item) =>
        `${item.field} must be ${item.comparison} ${item.expected}; observed ${item.observed}`,
    )
    .join("; ");
export function completionRefusal(raw: unknown): string {
  const value = historyObject(raw);
  if (value.error !== "import_completion_refused") return invalidHistory();
  return completionDifferenceText(completionDifferences(value.differences));
}
