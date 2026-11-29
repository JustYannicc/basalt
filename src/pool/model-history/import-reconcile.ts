import type { HistoryDatabase } from "./schema.ts";

const hex = "0123456789abcdef";
// IDs and source records match ^[0-9a-f]{64}$ (schema check), so [prefix, next prefix) ranges
// ending at "g" cover each row exactly once in a deterministic collation; ranges refuse otherwise.
const bounds = [...[...hex].flatMap((first) => [...hex].map((second) => first + second)), "g"];
export const reconcileRanges = bounds.length - 1;
type Scope = { pool: string; source: string };

/**
 * At most about this many rows per statement: a range is read in as many equal ID-prefix sub-ranges
 * (16 per extra hex digit) as its share of the table's estimated size needs, so each statement
 * stays far inside its 5 s bound. Up to `maxTableRows` that is 16 statements of at most ~1,400.
 */
const statementRows = 2_000;
/** What one cold range costs, as measured below; the pacing assumes it before it has seen one. */
const coldRowsPerSecond = 1_900;
/**
 * One range is 1/256 of the whole table, every source, and its rows are fetched from the heap at
 * random by primary key. Measured cold at production size on the smallest database size with
 * storage throttled to 3,000 random reads a second: about 1,900 rows a second. A range must finish
 * with room inside the 20 s session, so above this estimated size the dry run refuses before it
 * reads, instead of failing in the middle; a range then needs a cheaper read, not a longer call.
 */
export const maxTableRows = 5_800_000;
/** Memory bound for one range's IDs in the Worker: about 65 bytes each, so at most about 3 MB. */
const maxRangeRows = 2 * Math.ceil(maxTableRows / 256);

/** The table holds more rows than one range can be read in, inside a call, with room. */
export class ReconcileTooLarge extends Error {
  constructor() {
    super("The history table is too large for import completion to read a range in one call");
  }
}

/** The planner's estimate of the table's rows, from its partitions' statistics; reads no row. */
async function estimatedRows(db: HistoryDatabase) {
  const result = await db.query(
    `SELECT COALESCE(sum(GREATEST(c.reltuples,0)),0)::bigint::text AS rows
    FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = 'basalt_model_requests'::regclass`,
  );
  return Number(result.rows[0]!.rows);
}

/** The range's [low, high) ID-prefix sub-ranges, in order, covering it exactly. */
function subRanges(index: number, tableRows: number): [string, string][] {
  const perRange = tableRows / reconcileRanges;
  let digits = 0;
  while (digits < 3 && perRange / 16 ** digits > statementRows) digits++;
  const count = 16 ** digits;
  return Array.from({ length: count }, (_, part) => [
    bounds[index]! + (digits ? part.toString(16).padStart(digits, "0") : ""),
    part + 1 < count
      ? bounds[index]! + (part + 1).toString(16).padStart(digits, "0")
      : bounds[index + 1]!,
  ]);
}

async function sha256Hex(text: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * One range's count, first and last time and IDs digest, computed here exactly as the manifest
 * proof does: IDs sorted in byte order, joined by newlines, hashed. Nothing relies on the
 * database's ORDER BY or collation; every row is checked to lie in its sub-range in byte order.
 */
async function readRange(db: HistoryDatabase, scope: Scope, index: number, tableRows: number) {
  const ids: string[] = [];
  let first: string | null = null,
    last: string | null = null;
  for (const [low, high] of subRanges(index, tableRows)) {
    // The limit bounds memory even when the table's statistics are stale or missing.
    const { rows } = await db.query(
      `SELECT id::text AS id, timestamp_exact AS at FROM basalt_model_requests
      WHERE pool=$1 AND source=$2 AND id >= $3 AND id < $4 LIMIT $5`,
      [scope.pool, scope.source, low, high, maxRangeRows + 1 - ids.length],
    );
    for (const row of rows) {
      const id = String(row.id),
        at = String(row.at);
      if (!(id >= low && id < high))
        throw new Error("Import completion ranges do not match the ID prefixes");
      ids.push(id);
      if (first === null || at < first) first = at;
      if (last === null || at > last) last = at;
    }
    if (ids.length > maxRangeRows) throw new ReconcileTooLarge();
  }
  ids.sort();
  return {
    bucket: ids.length ? bounds[index]! : null,
    rows: ids.length,
    first,
    last,
    digest: ids.length ? await sha256Hex(ids.join("\n")) : null,
  };
}

/**
 * The usage rollup's insert trigger. It is the change mark's only writer, so plan and apply refuse
 * while it is missing or not enabled for every session.
 */
export const changeMarkTrigger = "basalt_model_usage_rollup";
/** The rollup trigger the change mark relies on is missing or not enabled for every session. */
export class ReconcileUnguarded extends Error {
  constructor() {
    super("Import completion has no change mark to rely on");
  }
}

/** Missing ranges, or (ranges 0) rows added or rewritten since the first range was stored. */
export class ReconcileIncomplete extends Error {
  readonly ranges: number;
  constructor(ranges: number) {
    super("Import completion reconciliation is incomplete");
    this.ranges = ranges;
  }
}

/**
 * The pool connection is transaction-pooled, so every limit is transaction-local. Parallel
 * workers made index reads 2.6x slower on the smallest primary (17.8 s vs 6.8 s).
 */
export async function inLimitedTransaction<T>(
  db: HistoryDatabase,
  begin: string,
  work: () => Promise<T>,
): Promise<T> {
  await db.query(`${begin}; SET LOCAL lock_timeout = '500ms'; SET LOCAL statement_timeout = '5s';
    SET LOCAL work_mem = '8MB'; SET LOCAL max_parallel_workers_per_gather = 0`);
  try {
    const result = await work();
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/**
 * What moves whenever a row of this pool's source is added, read in the caller's snapshot without
 * counting the source: the request count the usage rollup keeps for it. The rollup's trigger adds
 * every inserted row inside the inserting transaction, in every session, replica-mode imports
 * included, so a snapshot sees the rows and the mark move together. History rows are append-only
 * (UPDATE, DELETE and TRUNCATE are refused by trigger), so an equal mark means no row was added
 * since the first range was read; the table's update and delete counter, read from statistics,
 * also turns a bypassed rewrite trigger into stale. A recompute of an hour can move the mark
 * without an insert; that only starts reconciliation over. The source's exact count is the stored
 * ranges' sum. Not seen: the database owner's own DDL, such as an insert aimed at one partition
 * directly (the parent's statement trigger does not fire), disabling the trigger around an insert
 * between two reads, or truncating or detaching a partition. No product path does any of these.
 */
async function changeMark(db: HistoryDatabase, scope: Scope) {
  const trigger = await db.query(
    `SELECT tgenabled AS enabled FROM pg_trigger
    WHERE tgrelid = 'basalt_model_requests'::regclass AND tgname = $1 AND NOT tgisinternal`,
    [changeMarkTrigger],
  );
  if (trigger.rows.length !== 1 || trigger.rows[0]!.enabled !== "A") throw new ReconcileUnguarded();
  const mark = await db.query(
    `SELECT COALESCE(sum(requests),0)::text AS mark FROM basalt_model_usage_hourly
    WHERE pool=$1 AND source=$2`,
    [scope.pool, scope.source],
  );
  const rewrites = await db.query(
    `SELECT COALESCE(sum(n_tup_upd + n_tup_del),0)::text AS rewrites FROM pg_stat_user_tables
    WHERE schemaname = current_schema() AND relname LIKE 'basalt\\_model\\_requests%'`,
  );
  return { fence: String(mark.rows[0]!.mark), rewrites: String(rewrites.rows[0]!.rewrites) };
}

/**
 * Stores per-range digests for as many ranges as fit in budgetMs, each range in its own short
 * transaction, so a large source reconciles across operator calls instead of racing the session's
 * total deadline. The first call records the change mark the plan checks. A range starts only
 * when the previous one's time still fits the budget, so a cold call reads one range and stops.
 */
export async function reconcileStep(db: HistoryDatabase, scope: Scope, budgetMs: number) {
  const started = Date.now();
  const stored = (
    await db.query(
      `SELECT range_index, fence::text AS fence, rewrites::text AS rewrites
      FROM basalt_model_import_reconcile WHERE pool=$1 AND source=$2`,
      [scope.pool, scope.source],
    )
  ).rows;
  const fence = stored.length
    ? { fence: String(stored[0]!.fence), rewrites: String(stored[0]!.rewrites) }
    : await inLimitedTransaction(
        db,
        "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
        () => changeMark(db, scope),
      );
  const done = new Set(stored.map((row) => Number(row.range_index)));
  if (done.size === reconcileRanges) return { computed: 0, ranges: done.size, complete: true };
  // Only before a range is read: a table that grew after the last range still plans.
  const tableRows = await estimatedRows(db);
  if (tableRows > maxTableRows) throw new ReconcileTooLarge();
  // The next range is assumed as slow as the slowest so far, and never faster than a cold one.
  let computed = 0,
    slowestRangeMs = (tableRows / reconcileRanges / coldRowsPerSecond) * 1000;
  for (let index = 0; index < reconcileRanges; index++) {
    if (done.has(index)) continue;
    if (computed && Date.now() - started + slowestRangeMs > budgetMs) break;
    const rangeStarted = Date.now();
    // One snapshot for the range's sub-ranges and its stored row.
    await inLimitedTransaction(
      db,
      "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ",
      async () => {
        const row = await readRange(db, scope, index, tableRows);
        await db.query(
          `INSERT INTO basalt_model_import_reconcile
        (pool,source,fence,rewrites,range_index,bucket,rows,first_at,last_at,digest)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (pool,source,range_index) DO NOTHING`,
          [
            scope.pool,
            scope.source,
            fence.fence,
            fence.rewrites,
            index,
            row.bucket,
            row.rows,
            row.first,
            row.last,
            row.digest,
          ],
        );
      },
    );
    slowestRangeMs = Math.max(slowestRangeMs, Date.now() - rangeStarted);
    done.add(index);
    computed++;
  }
  return { computed, ranges: done.size, complete: done.size === reconcileRanges };
}

/** Drops stored progress, so the next step starts again from a new fence. */
export async function resetReconcile(db: HistoryDatabase, scope: Scope) {
  await db.query("DELETE FROM basalt_model_import_reconcile WHERE pool=$1 AND source=$2", [
    scope.pool,
    scope.source,
  ]);
}

/**
 * Inside the caller's REPEATABLE READ snapshot: the reconciliation result from complete progress
 * whose change mark still holds; otherwise ReconcileIncomplete. An unchanged mark means every
 * stored digest is still exact. The IDs digest combines the ranges in byte order, as the proof does.
 */
export async function reconciledProgress(db: HistoryDatabase, scope: Scope) {
  const isolation = await db.query("SELECT current_setting('transaction_isolation') AS level");
  if (isolation.rows[0]?.level !== "repeatable read")
    throw new Error("Import completion reconciliation needs one REPEATABLE READ snapshot");
  const ranges = (
    await db.query(
      `SELECT fence::text AS fence, rewrites::text AS rewrites, bucket, rows::text AS rows,
        first_at, last_at, digest
      FROM basalt_model_import_reconcile WHERE pool=$1 AND source=$2`,
      [scope.pool, scope.source],
    )
  ).rows;
  if (ranges.length !== reconcileRanges) throw new ReconcileIncomplete(ranges.length);
  const current = await changeMark(db, scope);
  if (
    !ranges.every((range) => range.fence === current.fence && range.rewrites === current.rewrites)
  )
    throw new ReconcileIncomplete(0);
  const filled = ranges
    .filter((range) => BigInt(String(range.rows)) > 0n)
    .map((range) => ({
      bucket: String(range.bucket),
      digest: String(range.digest),
      first: String(range.first_at),
      last: String(range.last_at),
    }))
    .sort((a, b) => (a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0));
  const byteOrder = (values: string[]) => values.sort();
  return {
    rows: ranges.reduce((sum, range) => sum + BigInt(String(range.rows)), 0n).toString(),
    frozenFrom: filled.length ? byteOrder(filled.map((range) => range.first))[0]! : null,
    frozenTo: filled.length ? byteOrder(filled.map((range) => range.last)).at(-1)! : null,
    idsDigest: await sha256Hex(filled.map((range) => `${range.bucket}:${range.digest}`).join("\n")),
  };
}
