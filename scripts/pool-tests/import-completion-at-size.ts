/**
 * Import completion at production size, against a database the operator starts for it. Not a
 * unit test: it needs minutes and a database whose storage is not cached.
 *
 *   load: AT_SIZE_PHASE=load POOL_TEST_ADMIN_URL=<loopback> node scripts/pool-tests/import-completion-at-size.ts
 *         writes the import (2,263,794 rows by default) and live capture rows beside it through the
 *         real schema and triggers, then the selection a correct manifest proof would make.
 *   run:  restart the database and drop its file cache first, then AT_SIZE_PHASE=run with the same
 *         URL. Drives the lane's own client against the pool's real handler with the production
 *         session and budgets, and prints every call's time and the rows the database read.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { importCompletionOperation } from "../production-ops/import-completion.ts";
import { handleImportCompletionOps } from "../../src/pool/model-history/import-completion-ops.ts";
import { importCompletionOpsName } from "../../src/pool/model-history/import-completion-ops-paths.ts";
import { importCompletionScope } from "../../src/pool/model-history/import-completion-contract.ts";
import { migrateModelHistory } from "../../src/pool/model-history/schema.ts";
import { digest } from "../../src/pool/backend-users.ts";
import { historySchemaFixture } from "./history-fixture.ts";

const url = new URL(process.env.POOL_TEST_ADMIN_URL ?? "");
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname), "a loopback database only");
const schema = "import_at_size";
const scoped = new URL(url);
scoped.searchParams.set("options", `-c search_path=${schema}`);
const importRows = Number(process.env.AT_SIZE_IMPORT_ROWS ?? 2_263_794);
const otherRows = Number(process.env.AT_SIZE_OTHER_ROWS ?? 1_300_000);
const selectionFile = process.env.AT_SIZE_SELECTION ?? "import-at-size.selection.json";
const bucketsFile = process.env.AT_SIZE_BUCKETS ?? "import-at-size.buckets.json";
// A call must end with this much of the 20 s session to spare.
const longestCallMs = 15_000;
const pool = "app_00000000-0000-4000-8000-00000000a512";
const source = "11111111-2222-4333-8444-555555555555";
const key = "a".repeat(64);
const target = "https://lane.test";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

const insertBatch = (
  from: number,
  to: number,
  rowSource: string,
  rowPool: string,
  tag: string,
  start: string,
) => `INSERT INTO basalt_model_requests
  (id,source,source_record,timestamp,timestamp_exact,pool,token_quality,failed,cost_basis,attribution,
   input_tokens,output_tokens,total_tokens,model,provider)
  SELECT encode(sha256(convert_to('${tag}-id-'||g,'UTF8')),'hex'), '${rowSource}',
    encode(sha256(convert_to('${tag}-record-'||g,'UTF8')),'hex'), t, to_char(t AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.US"000Z"'), '${rowPool}', 'complete', false, 'unpriced', 'unknown',
    g % 5000, g % 700, g % 5000 + g % 700, 'model-'||(g % 7), 'provider-'||(g % 3)
  FROM generate_series(${from},${to}) g
  CROSS JOIN LATERAL (SELECT timestamptz '${start}' + g * interval '6.9 seconds' AS t) at_time`;

async function load() {
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await historySchemaFixture(client, schema);
    await client.query(`SET search_path TO ${schema}`);
    await migrateModelHistory(client);
    const scope = await importCompletionScope({ pool, source });
    const live = await digest("home-local-v1");
    const started = Date.now();
    for (let from = 1; from <= importRows; from += 50_000)
      await client.query(
        insertBatch(
          from,
          Math.min(importRows, from + 49_999),
          scope.source,
          scope.pool,
          "import",
          "2026-05-05T11:32:18Z",
        ),
      );
    for (const [index, otherPool] of ["app_other-pool-1", scope.pool].entries())
      for (let from = 1; from <= otherRows / 2; from += 50_000)
        await client.query(
          insertBatch(
            from,
            Math.min(otherRows / 2, from + 49_999),
            live,
            otherPool.startsWith("app_") ? (await digest(otherPool)).slice(0, 16) : otherPool,
            `live${index}`,
            "2026-11-11T10:00:00Z",
          ),
        );
    console.log(
      JSON.stringify({ phase: "load", seconds: Math.round((Date.now() - started) / 1000) }),
    );
    await client.query("VACUUM ANALYZE basalt_model_requests");
    await client.query("CHECKPOINT");
    await writeManifestSide(client, scope);
  } finally {
    await client.end();
  }
}

/**
 * The selection a correct manifest proof makes, and each of the 256 ranges' count and digest,
 * from the rows themselves, sorted and hashed in JavaScript as the proof does.
 */
async function writeManifestSide(client: pg.Client, scope: { pool: string; source: string }) {
  {
    const rows = (
      await client.query(
        "SELECT id::text AS id, timestamp_exact AS at FROM basalt_model_requests WHERE pool=$1 AND source=$2",
        [scope.pool, scope.source],
      )
    ).rows as { id: string; at: string }[];
    assert.equal(rows.length, importRows);
    const buckets = new Map<string, string[]>();
    for (const row of rows) {
      const bucket = buckets.get(row.id.slice(0, 2)) ?? [];
      bucket.push(row.id);
      buckets.set(row.id.slice(0, 2), bucket);
    }
    const perRange = Object.fromEntries(
      [...buckets.keys()].map((prefix) => [
        prefix,
        { rows: buckets.get(prefix)!.length, digest: sha(buckets.get(prefix)!.sort().join("\n")) },
      ]),
    );
    writeFileSync(bucketsFile, JSON.stringify(perRange));
    const idsDigest = sha(
      Object.keys(perRange)
        .sort()
        .map((prefix) => `${prefix}:${perRange[prefix]!.digest}`)
        .join("\n"),
    );
    const times = rows.map((row) => row.at).sort();
    writeFileSync(
      selectionFile,
      JSON.stringify({
        poolScope: scope.pool,
        sourceScope: scope.source,
        frozenFrom: times[0],
        frozenTo: times.at(-1),
        afterSourceId: "0",
        upperSourceId: String(importRows),
        verifiedRows: String(importRows),
        manifestDigest: sha("manifest"),
        accountMappingDigest: sha("map"),
        idsDigest,
      }),
    );
    console.log(JSON.stringify({ phase: "selection", rows: rows.length, ranges: buckets.size }));
  }
}

/** Writes the manifest side again from an already loaded database. */
async function manifestSide() {
  const client = new pg.Client({ connectionString: scoped.toString() });
  await client.connect();
  try {
    await writeManifestSide(client, await importCompletionScope({ pool, source }));
  } finally {
    await client.end();
  }
}

/** Rows the database read from the history table's indexes and heap, across its partitions. */
async function readsSoFar(client: pg.Client) {
  const result = await client.query(
    `SELECT (SELECT COALESCE(sum(idx_tup_read),0) FROM pg_stat_user_indexes
        WHERE schemaname=$1 AND relname LIKE 'basalt\\_model\\_requests%')::bigint AS index_rows,
      COALESCE(sum(seq_tup_read),0)::bigint AS seq_rows, COALESCE(sum(idx_tup_fetch),0)::bigint AS fetched
     FROM pg_stat_user_tables WHERE schemaname=$1 AND relname LIKE 'basalt\\_model\\_requests%'`,
    [schema],
  );
  return result.rows[0] as { index_rows: string; seq_rows: string; fetched: string };
}

async function run() {
  const request = readFileSync(selectionFile, "utf8");
  const stats = new pg.Client({ connectionString: url.toString() });
  await stats.connect();
  const calls: { ms: number; status: number; indexRows: number; heapRows: number }[] = [];
  const fetcher = (async (address: string | URL | Request, init?: RequestInit) => {
    const before = await readsSoFar(stats);
    const started = Date.now();
    const response = await handleImportCompletionOps(
      new Request(address, init),
      scoped.toString(),
      key,
      target,
    );
    // Statistics arrive at transaction end; the pause lets the collector catch up before the read.
    await new Promise((resolve) => setTimeout(resolve, 600));
    const after = await readsSoFar(stats);
    calls.push({
      ms: Date.now() - started,
      status: response.status,
      indexRows: Number(after.index_rows) - Number(before.index_rows),
      heapRows:
        Number(after.fetched) -
        Number(before.fetched) +
        Number(after.seq_rows) -
        Number(before.seq_rows),
    });
    console.log(JSON.stringify({ call: calls.length, ...calls.at(-1) }));
    return response;
  }) as typeof fetch;
  const input = (action: string, mode: string, extra: Record<string, unknown> = {}) => ({
    target,
    signingKey: key,
    action,
    mode,
    selection: importCompletionOpsName,
    request,
    recipient: "none",
    planSha256: "",
    go: "",
    ...extra,
  });
  const started = Date.now();
  let dispatches = 1;
  let outcome: Record<string, unknown>;
  try {
    // As an operator does: a run that ends with "reconciling" keeps its progress; dispatch again.
    let plan: Record<string, unknown> | undefined;
    for (let dispatch = 1; plan === undefined; dispatch++) {
      try {
        plan = await importCompletionOperation(input("migrate", "dry-run"), fetcher);
      } catch (error) {
        const receipt = (error as { receipt?: { completion?: { reason?: string } } }).receipt;
        if (receipt?.completion?.reason !== "reconciling" || dispatch >= 4) throw error;
        dispatches = dispatch + 1;
        console.log(JSON.stringify({ dispatch: dispatches, after: "reconciling" }));
      }
    }
    const applied = await importCompletionOperation(
      input("migrate", "apply", {
        previous: plan,
        planSha256: plan.planSha256,
        go: `GO ${String(plan.planSha256)}`,
      }),
      fetcher,
    );
    // Every stored range against the manifest side, all 256, not a sample.
    const expected = JSON.parse(readFileSync(bucketsFile, "utf8")) as Record<
      string,
      { rows: number; digest: string }
    >;
    const stored = await stats.query(
      `SELECT range_index, bucket, rows::int AS rows, digest FROM ${schema}.basalt_model_import_reconcile
      ORDER BY range_index`,
    );
    assert.equal(stored.rows.length, 256);
    let compared = 0;
    for (const row of stored.rows) {
      const prefix = (row.range_index as number).toString(16).padStart(2, "0");
      const want = expected[prefix];
      assert.equal(row.rows, want?.rows ?? 0, `range ${prefix} rows`);
      assert.equal(row.digest, want?.digest ?? null, `range ${prefix} digest`);
      compared++;
    }
    const widest = Math.max(...stored.rows.map((row) => row.rows as number));
    outcome = {
      result: "certified",
      dispatches,
      writes: applied.writes,
      matches: applied.matches,
      rangesCompared: compared,
      mostIdsInOneRange: widest,
      idBytesInOneRange: widest * 65,
    };
  } catch (error) {
    const receipt = (error as { receipt?: unknown }).receipt;
    outcome = { result: "refused", receipt };
  } finally {
    await stats.end();
  }
  const times = calls.map((call) => call.ms).sort((a, b) => a - b);
  if (outcome.result === "certified")
    assert.ok(times.at(-1)! <= longestCallMs, `longest call ${times.at(-1)} ms`);
  console.log(
    JSON.stringify({
      phase: "run",
      ...outcome,
      calls: calls.length,
      seconds: Math.round((Date.now() - started) / 1000),
      longestCallMs: times.at(-1),
      medianCallMs: times[Math.floor(times.length / 2)],
      indexRows: calls.reduce((sum, call) => sum + call.indexRows, 0),
      heapRows: calls.reduce((sum, call) => sum + call.heapRows, 0),
    }),
  );
}

await (process.env.AT_SIZE_PHASE === "run"
  ? run()
  : process.env.AT_SIZE_PHASE === "manifest"
    ? manifestSide()
    : load());
