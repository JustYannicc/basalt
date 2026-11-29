import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { productionOperation } from "../production-ops/client.ts";
import { importCompletionOperation } from "../production-ops/import-completion.ts";
import { failureReceipt, OperationFailure } from "../production-ops/failure.ts";
import { handleImportCompletionOps } from "../../src/pool/model-history/import-completion-ops.ts";
import { importCompletionOpsName } from "../../src/pool/model-history/import-completion-ops-paths.ts";
import { importCompletionScope } from "../../src/pool/model-history/import-completion-contract.ts";
import { digest } from "../../src/pool/backend-users.ts";
import { maxTableRows, reconcileRanges } from "../../src/pool/model-history/import-reconcile.ts";
import { HistoryTimeoutFailure } from "../../src/pool/model-history/series-deadline.ts";
import type { HistoryDatabase } from "../../src/pool/model-history/schema.ts";
import { pool, seriesFixture } from "./series-fixture.ts";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const key = "a".repeat(64);
const target = "https://lane.test";
const source = "11111111-2222-4333-8444-555555555555";
const at = "2026-01-01T00:45:00.000000000Z";
function idsDigest(ids: string[]) {
  const prefixes = [...new Set(ids.map((id) => id.slice(0, 2)))].sort();
  return sha(
    prefixes
      .map(
        (prefix) =>
          `${prefix}:${sha(
            ids
              .filter((id) => id.startsWith(prefix))
              .sort()
              .join("\n"),
          )}`,
      )
      .join("\n"),
  );
}
function connection(schema: string) {
  const url = new URL(process.env.POOL_TEST_ADMIN_URL!);
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname));
  url.searchParams.set("options", `-c search_path=${schema}`);
  return url.toString();
}
async function requestFor(ids: string[]) {
  const scope = await importCompletionScope({ pool, source });
  return {
    poolScope: scope.pool,
    sourceScope: scope.source,
    frozenFrom: at,
    frozenTo: at,
    afterSourceId: "0",
    upperSourceId: String(ids.length),
    verifiedRows: String(ids.length),
    manifestDigest: sha("manifest"),
    accountMappingDigest: sha("map"),
    idsDigest: idsDigest(ids),
  };
}

/** The lane's own client, against the pool's real handler and route over the fixture database. */
function lane(
  schema: string,
  options: {
    budgetMs?: number;
    signingKey?: string;
    /** Through production-ops' own dispatch, with the lane's real pacing (only for no-call cases). */
    viaClient?: boolean;
    beforeCall?: () => Promise<unknown>;
    afterCall?: () => Promise<unknown>;
    session?: <T>(work: (db: HistoryDatabase) => Promise<T>) => Promise<T>;
  } = {},
) {
  let calls = 0;
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    calls++;
    await options.beforeCall?.();
    const response = await handleImportCompletionOps(
      new Request(url, init),
      connection(schema),
      key,
      target,
      {
        budgetMs: options.budgetMs ?? Number.POSITIVE_INFINITY,
        ...(options.session ? { session: options.session } : {}),
      },
    );
    await options.afterCall?.();
    return response;
  }) as typeof fetch;
  const run = (
    action: "inventory" | "migrate",
    mode: "dry-run" | "apply",
    request: unknown,
    apply: { previous?: unknown; planSha256?: string; go?: string } = {},
  ) => {
    const input = {
      target,
      signingKey: options.signingKey ?? key,
      action,
      mode,
      selection: importCompletionOpsName,
      request: JSON.stringify(request),
      recipient: "",
      planSha256: apply.planSha256 ?? "",
      go: apply.go ?? "",
      ...(apply.previous === undefined ? {} : { previous: apply.previous }),
    };
    return options.viaClient
      ? productionOperation(input, fetcher)
      : importCompletionOperation(input, fetcher, { pauseMs: 0, retryMs: 0 });
  };
  return { run, calls: () => calls };
}
const goFor = (plan: Record<string, unknown>) => ({
  previous: plan,
  planSha256: String(plan.planSha256),
  go: `GO ${String(plan.planSha256)}`,
});
async function refusal(work: Promise<unknown>) {
  let caught: unknown;
  await work.catch((error: unknown) => (caught = error));
  assert.ok(caught instanceof OperationFailure, String(caught));
  // As run.ts keeps it, after the closed-vocabulary copy.
  return failureReceipt(caught.receipt)!;
}

test("the lane reconciles across calls, writes one certificate, reads it back, and a repeat writes nothing", async () => {
  await seriesFixture(async ({ db, schema, insert }) => {
    const scope = await importCompletionScope({ pool, source });
    const ids = (await insert(...Array.from({ length: 40 }, () => ({ source: scope.source })))).map(
      (row) => row.id,
    );
    const request = await requestFor(ids);
    // A zero budget stores one range per call, standing in for a source too large for one session.
    const ops = lane(schema, { budgetMs: 0 });
    const before = await ops.run("inventory", "dry-run", request);
    assert.deepEqual(
      { certificate: before.certificate, matches: before.matches },
      { certificate: null, matches: false },
    );

    const plan = await ops.run("migrate", "dry-run", request);
    assert.equal(plan.reconciled, true);
    assert.equal(plan.contiguous, true);
    assert.equal(plan.progressWrites, true);
    assert.ok(Number(plan.calls) > reconcileRanges, `calls ${String(plan.calls)}`);
    assert.match(String(plan.planSha256), /^[a-f0-9]{64}$/);
    assert.deepEqual(plan.actual, {
      rows: "40",
      frozenFrom: at,
      frozenTo: at,
      idsDigest: request.idsDigest,
    });
    const progress = await db.query("SELECT count(*)::int AS n FROM basalt_model_import_reconcile");
    assert.equal(progress.rows[0]!.n, reconcileRanges);
    assert.equal((await db.query("SELECT 1 FROM basalt_model_import_completion")).rows.length, 0);

    const applied = await ops.run("migrate", "apply", request, goFor(plan));
    const { poolScope: _pool, sourceScope: _source, afterSourceId: _after, ...terms } = request;
    assert.deepEqual(
      {
        writes: applied.writes,
        repeated: applied.repeated,
        matches: applied.matches,
        certificate: applied.certificate,
      },
      { writes: 1, repeated: false, matches: true, certificate: terms },
    );
    const stored = await db.query(
      "SELECT pool,source,completed_at::text AS at FROM basalt_model_import_completion",
    );
    assert.deepEqual(
      stored.rows.map(({ pool, source }) => ({ pool, source })),
      [{ pool: scope.pool, source: scope.source }],
    );

    const again = await ops.run("migrate", "apply", request, goFor(plan));
    assert.deepEqual(
      { writes: again.writes, repeated: again.repeated, matches: again.matches },
      { writes: 0, repeated: true, matches: true },
    );
    const after = await db.query(
      "SELECT completed_at::text AS at FROM basalt_model_import_completion",
    );
    assert.deepEqual(after.rows, [{ at: stored.rows[0]!.at }]);

    const verified = await ops.run("inventory", "dry-run", request);
    assert.deepEqual(
      { certificate: verified.certificate, matches: verified.matches },
      { certificate: terms, matches: true },
    );

    // A row added later: the certificate still stands, but an apply is no repeat and deletes nothing.
    await insert({ source: scope.source });
    const grown = await refusal(ops.run("migrate", "apply", request, goFor(plan)));
    assert.equal(grown.completion?.differences?.[0]?.field, "reconciledRanges");
    const kept = await db.query("SELECT count(*)::int AS n FROM basalt_model_import_reconcile");
    assert.equal(kept.rows[0]!.n, reconcileRanges);
  });
});

test("a source missing one row is refused at the dry run, naming the values that differ", async () => {
  await seriesFixture(async ({ db, schema, insert, row }) => {
    const scope = await importCompletionScope({ pool, source });
    const stored = await insert({ source: scope.source }, { source: scope.source });
    const missing = await row({ source: scope.source });
    const request = await requestFor([...stored, missing].map((entry) => entry.id));
    const receipt = await refusal(lane(schema).run("migrate", "dry-run", request));
    assert.equal(receipt.completion?.reason, "differences");
    assert.deepEqual(
      receipt.completion?.differences?.find((item) => item.field === "verifiedRows"),
      { field: "verifiedRows", comparison: "equal", expected: "3", observed: "2" },
    );
    assert.ok(receipt.completion?.differences?.some((item) => item.field === "idsDigest"));
    assert.equal((await db.query("SELECT 1 FROM basalt_model_import_completion")).rows.length, 0);
  });
});

test("an apply whose plan went stale is refused and writes nothing; a mismatched checksum or GO never calls", async () => {
  await seriesFixture(async ({ db, schema, insert }) => {
    const scope = await importCompletionScope({ pool, source });
    const ids = (await insert({ source: scope.source }, { source: scope.source })).map(
      (entry) => entry.id,
    );
    const request = await requestFor(ids);
    const ops = lane(schema);
    const plan = await ops.run("migrate", "dry-run", request);

    const calls = ops.calls();
    const other = "b".repeat(64);
    for (const apply of [
      { previous: plan, planSha256: other, go: `GO ${other}` },
      { previous: plan, planSha256: String(plan.planSha256), go: "GO" },
      { ...goFor(plan), previous: { ...plan, requestSha256: other } },
    ]) {
      const receipt = await refusal(ops.run("migrate", "apply", request, apply));
      assert.equal(receipt.completion?.reason, "previous_mismatch");
    }
    assert.equal(ops.calls(), calls);

    // A row added after the dry run: the stored progress no longer holds, so the plan is stale.
    await insert({ source: scope.source });
    const receipt = await refusal(ops.run("migrate", "apply", request, goFor(plan)));
    assert.equal(receipt.completion?.reason, "differences");
    assert.deepEqual(receipt.completion?.differences, [
      {
        field: "reconciledRanges",
        comparison: "equal",
        expected: String(reconcileRanges),
        observed: "0",
      },
    ]);
    assert.equal((await db.query("SELECT 1 FROM basalt_model_import_completion")).rows.length, 0);
    const kept = await db.query("SELECT count(*)::int AS n FROM basalt_model_import_reconcile");
    assert.equal(kept.rows[0]!.n, reconcileRanges);
  });
});

test("a request with any other key, or naming the pool itself, is refused before any call", async () => {
  await seriesFixture(async ({ schema, insert }) => {
    const scope = await importCompletionScope({ pool, source });
    const ids = (await insert({ source: scope.source })).map((entry) => entry.id);
    const request = await requestFor(ids);
    const { poolScope: _scope, ...unscoped } = request;
    const ops = lane(schema, { viaClient: true });
    for (const wrong of [
      { ...request, note: "x" },
      { ...unscoped, pool },
      { ...request, verifiedRows: 1 },
      [request],
    ])
      for (const [action, mode] of [
        ["inventory", "dry-run"],
        ["migrate", "dry-run"],
      ] as const) {
        const receipt = await refusal(ops.run(action, mode, wrong));
        assert.equal(receipt.completion?.reason, "request_invalid");
      }
    assert.equal(ops.calls(), 0);

    // Only the release signer's envelope has authority.
    const forged = lane(schema, { signingKey: "c".repeat(64) });
    const receipt = await refusal(forged.run("migrate", "dry-run", request));
    assert.equal(receipt.completion?.reason, "unauthenticated");

    // Live capture's own sources are never certified.
    for (const live of ["home-local-v1", "pool-gateway-v1"]) {
      const liveRequest = { ...request, sourceScope: await digest(live) };
      const refused = await refusal(lane(schema).run("migrate", "dry-run", liveRequest));
      assert.equal(refused.completion?.reason, "live_source");
    }
  });
});

test("a source that keeps changing while it reconciles is refused after one restart", async () => {
  await seriesFixture(async ({ db, schema, insert }) => {
    const scope = await importCompletionScope({ pool, source });
    const ids = (await insert({ source: scope.source })).map((entry) => entry.id);
    // One range per call, and a row written into the source before every call.
    const ops = lane(schema, { budgetMs: 0, beforeCall: () => insert({ source: scope.source }) });
    const receipt = await refusal(ops.run("migrate", "dry-run", await requestFor(ids)));
    assert.equal(receipt.completion?.reason, "source_changed");
    assert.ok(ops.calls() > 2 * reconcileRanges && ops.calls() < 3 * reconcileRanges + 3);
    assert.equal((await db.query("SELECT 1 FROM basalt_model_import_completion")).rows.length, 0);
  });
});

/** Sets the planner's row estimate the operation sizes its reads by, on one partition. */
async function estimateTable(client: { query(text: string): Promise<unknown> }, rows: number) {
  await client.query(
    `UPDATE pg_class SET reltuples = ${rows} WHERE oid = 'basalt_model_requests_0'::regclass`,
  );
}

/** Index entries and heap rows read from the history table so far, by this test's own backend. */
async function historyReads(db: HistoryDatabase) {
  // Pending counts reach the shared statistics at this statement's end; the next read sees them.
  await db.query("SELECT pg_stat_force_next_flush()");
  await db.query("SELECT pg_stat_clear_snapshot()");
  const row = (
    await db.query(
      `SELECT (SELECT COALESCE(sum(idx_tup_read),0) FROM pg_stat_user_indexes
          WHERE schemaname = current_schema() AND relname LIKE 'basalt\\_model\\_requests%')
        + (SELECT COALESCE(sum(seq_tup_read),0) FROM pg_stat_user_tables
          WHERE schemaname = current_schema() AND relname LIKE 'basalt\\_model\\_requests%')
        AS rows`,
    )
  ).rows[0]!;
  return Number(row.rows);
}

test("each call reads a bounded share of the history table, however large the source is", async () => {
  await seriesFixture(async ({ db, schema, client, insert }) => {
    const scope = await importCompletionScope({ pool, source });
    const [template] = await insert({ source: scope.source });
    const size = 50_000;
    // Synthetic copies of one row, as the bounded test makes them.
    await client.query(
      `INSERT INTO basalt_model_requests
      SELECT (jsonb_populate_record(NULL::basalt_model_requests, to_jsonb(t) || jsonb_build_object(
        'id', encode(sha256(convert_to('per-call-'||g,'UTF8')),'hex'),
        'source_record', encode(sha256(convert_to('per-call-record-'||g,'UTF8')),'hex')))).*
      FROM basalt_model_requests t CROSS JOIN generate_series(2,$2::int) g WHERE t.id=$1`,
      [template!.id, size],
    );
    await client.query("VACUUM ANALYZE basalt_model_requests");
    // The planner's estimate at production's size, so each range is read in 16 sub-statements.
    await estimateTable(client, 3_563_794);
    const ids = (
      await db.query("SELECT id::text AS id FROM basalt_model_requests WHERE source=$1", [
        scope.source,
      ])
    ).rows.map((row) => String(row.id));
    const perCall: number[] = [];
    const shape: { ranges: number; statements: number }[] = [];
    let before = await historyReads(db);
    let statements = 0;
    const stored = async () =>
      Number(
        (await db.query("SELECT count(*)::int AS n FROM basalt_model_import_reconcile")).rows[0]!.n,
      );
    let storedBefore = 0;
    // Every call in this test's own session, so its reads and range statements can be counted.
    const counted: HistoryDatabase = {
      query: (text, values) => {
        if (/FROM basalt_model_requests\s+WHERE pool=\$1 AND source=\$2 AND id >= \$3/.test(text))
          statements++;
        return db.query(text, values);
      },
    };
    const ops = lane(schema, {
      budgetMs: 0,
      session: (work) => work(counted),
      afterCall: async () => {
        const now = await historyReads(db);
        perCall.push(now - before);
        before = now;
        const ranges = await stored();
        shape.push({ ranges: ranges - storedBefore, statements });
        storedBefore = ranges;
        statements = 0;
      },
    });
    const plan = await ops.run("migrate", "dry-run", await requestFor(ids));
    assert.equal(plan.reconciled, true);
    // A range is 1/256 of the table and a call reads at most one. Each of its 16 statements may
    // also cost the planner's probe of the 16 partitions' index ends, a few entries each, at the
    // table's lowest and highest IDs. None of it grows with the source.
    const bound = 2 * Math.ceil(size / reconcileRanges) + 16 * 16 * 4;
    assert.ok(perCall.length > reconcileRanges);
    // At production's estimated size: one range per call, read in 16 statements; the plan reads none.
    assert.deepEqual(
      [...new Set(shape.map((call) => `${call.ranges}:${call.statements}`))].sort(),
      ["0:0", "1:16"],
    );
    assert.ok(
      perCall.every((rows) => rows <= bound),
      `largest call read ${Math.max(...perCall)} rows, bound ${bound}`,
    );
  });
});

test("an insert in replica mode still moves the change mark, so the plan goes stale", async () => {
  await seriesFixture(async ({ db, schema, client, insert }) => {
    const scope = await importCompletionScope({ pool, source });
    const ids = (await insert({ source: scope.source }, { source: scope.source })).map(
      (entry) => entry.id,
    );
    const request = await requestFor(ids);
    const ops = lane(schema);
    const plan = await ops.run("migrate", "dry-run", request);
    await client.query("SET session_replication_role = replica");
    await insert({ source: scope.source });
    await client.query("RESET session_replication_role");
    const receipt = await refusal(ops.run("migrate", "apply", request, goFor(plan)));
    assert.equal(receipt.completion?.differences?.[0]?.field, "reconciledRanges");
    assert.equal((await db.query("SELECT 1 FROM basalt_model_import_completion")).rows.length, 0);
  });
});

test("without the rollup trigger enabled for every session there is no change mark, and it refuses", async () => {
  await seriesFixture(async ({ schema, client, insert }) => {
    const scope = await importCompletionScope({ pool, source });
    const ids = (await insert({ source: scope.source })).map((entry) => entry.id);
    const request = await requestFor(ids);
    for (const state of ["DISABLE", "ENABLE"]) {
      await client.query(
        `ALTER TABLE basalt_model_requests ${state} TRIGGER basalt_model_usage_rollup`,
      );
      const receipt = await refusal(lane(schema).run("migrate", "dry-run", request));
      assert.equal(receipt.completion?.reason, "unguarded");
      assert.equal(receipt.completion?.phase, "reconcile");
    }
    await client.query(
      "ALTER TABLE basalt_model_requests ENABLE ALWAYS TRIGGER basalt_model_usage_rollup",
    );
    assert.equal((await lane(schema).run("migrate", "dry-run", request)).reconciled, true);
  });
});

test("a call the pool cannot answer says why, where and after how long, in fixed words", async () => {
  await seriesFixture(async ({ schema, insert }) => {
    const scope = await importCompletionScope({ pool, source });
    const ids = (await insert({ source: scope.source })).map((entry) => entry.id);
    const request = await requestFor(ids);
    const deadline = lane(schema, {
      session: () =>
        Promise.reject(
          new Error("Model history database deadline exceeded", {
            cause: new HistoryTimeoutFailure("total_deadline"),
          }),
        ),
    });
    const timedOut = await refusal(deadline.run("migrate", "dry-run", request));
    assert.equal(deadline.calls(), 4);
    assert.deepEqual(
      { ...timedOut.completion, elapsedMs: typeof timedOut.completion?.elapsedMs },
      {
        reason: "unavailable",
        cause: "timeout",
        timeout: "total_deadline",
        phase: "request",
        elapsedMs: "number",
      },
    );
    const database = lane(schema, {
      session: () =>
        Promise.reject(
          Object.assign(new Error("terminating connection, host db.example"), {
            code: "57P01",
            severity: "FATAL",
          }),
        ),
    });
    const failed = await refusal(database.run("inventory", "dry-run", request));
    assert.equal(failed.completion?.cause, "database");
    assert.equal(failed.completion?.sqlStateClass, "57");
    assert.ok(!JSON.stringify(failed).includes("example"));
    // A socket's error code is not a SQL state.
    const socket = lane(schema, {
      session: () => Promise.reject(Object.assign(new Error("write EPIPE"), { code: "EPIPE" })),
    });
    const broken = await refusal(socket.run("inventory", "dry-run", request));
    assert.equal(broken.completion?.cause, "other");
    assert.equal(broken.completion?.sqlStateClass, undefined);
  });
});

test("a table estimated past what one call can read is refused before any range is read", async () => {
  await seriesFixture(async ({ db, schema, client, insert }) => {
    const scope = await importCompletionScope({ pool, source });
    const ids = (await insert({ source: scope.source })).map((entry) => entry.id);
    await estimateTable(client, maxTableRows + 1);
    const receipt = await refusal(lane(schema).run("migrate", "dry-run", await requestFor(ids)));
    assert.equal(receipt.completion?.reason, "table_too_large");
    assert.equal(receipt.completion?.phase, "reconcile");
    const progress = await db.query("SELECT count(*)::int AS n FROM basalt_model_import_reconcile");
    assert.equal(progress.rows[0]!.n, 0);
  });
});
