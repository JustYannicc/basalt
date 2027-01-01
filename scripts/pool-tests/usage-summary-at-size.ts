/**
 * The overview's usage summary at a stated scale, against a database the operator starts for it.
 * Not a unit test: it needs minutes.
 *
 *   load:    AT_SIZE_PHASE=load POOL_TEST_ADMIN_URL=<loopback> node scripts/pool-tests/usage-summary-at-size.ts
 *            writes AT_SIZE_IMPORT_ROWS imported and AT_SIZE_HOME_ROWS Home requests over 180 days
 *            through the real schema, backfills both rollups and the capture-hour counts.
 *   measure: AT_SIZE_PHASE=measure with the same URL. Runs the default overview read (90 days, by
 *            provider, the page's own bounds) AT_SIZE_RUNS times and prints, per step, each
 *            statement's time, the rows its plan read from each table and the database's tuples.
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { digest, backendUserName } from "../../src/pool/backend-users.ts";
import { reference } from "../../src/pool/model-history/record.ts";
import { migrateModelHistory, type HistoryDatabase } from "../../src/pool/model-history/schema.ts";
import { poolUsageSummary } from "../../src/pool/model-history/summary.ts";
import {
  planUsageRollup,
  runUsageRollup,
} from "../../src/pool/model-history/usage-rollup-backfill.ts";
import type { HistoryReadStep } from "../../src/pool/model-history/read-failure.ts";
import { summaryRange } from "../../apps/pool/ui/summary-model.ts";
import { historySchemaFixture, homeMetadataFixture } from "./history-fixture.ts";
import { summaryPrices } from "./usage-summary-fixture.ts";

const url = new URL(process.env.POOL_TEST_ADMIN_URL ?? "");
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname), "a loopback database only");
const schema = "summary_at_size";
const scoped = new URL(url);
scoped.searchParams.set("options", `-c search_path=${schema}`);
const importRows = Number(process.env.AT_SIZE_IMPORT_ROWS ?? 250_000);
const homeRows = Number(process.env.AT_SIZE_HOME_ROWS ?? 30_000);
const runs = Number(process.env.AT_SIZE_RUNS ?? 5);
const stateFile = process.env.AT_SIZE_STATE ?? "summary-at-size.state.json";
const pool = "app_00000000-0000-4000-8000-00000000a513";

/** Twelve key profiles for imports and six per person for Home, as production's few accounts and models. */
const insertRows = (count: number, kind: "import" | "home") => `
  INSERT INTO basalt_model_requests (id,source,source_record,timestamp,timestamp_exact,pool,person,
    app_id,account,attribution,provider,model,api_type,input_tokens,output_tokens,cache_read_tokens,
    cache_write_tokens,reasoning_tokens,total_tokens,token_quality,failed,status_code,cost,currency,
    cost_basis)
  SELECT encode(sha256(convert_to('${kind}-id-'||n,'UTF8')),'hex'),$2,
    encode(sha256(convert_to('${kind}-record-'||n,'UTF8')),'hex'),at,
    to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US')||'000Z',$1,
    ${kind === "home" ? "$5" : "NULL"},${kind === "home" ? "CASE WHEN n%3=0 THEN 'app-a' END" : "NULL"},
    ${kind === "home" ? "CASE WHEN k%7=0 THEN $4 ELSE $3 END" : `'i:'||repeat('e',62)`},
    ${kind === "home" ? "CASE WHEN k%3=0 THEN 'charge-snapshot' ELSE 'key-at-capture' END" : "'import-owner'"},
    CASE WHEN k%4=3 THEN 'other-lab' ELSE 'fixture-lab' END,'fixture-model-'||(k%3),
    CASE k%4 WHEN 0 THEN 'responses' WHEN 1 THEN 'messages' WHEN 2 THEN 'chat-completions' ELSE 'responses' END,
    (CASE WHEN n%50=0 THEN 200001+n%60000 ELSE 1000+n%30000 END),n%500,n%300,n%50,n%30,
    (CASE WHEN n%50=0 THEN 200001+n%60000 ELSE 1000+n%30000 END)+n%500,
    CASE WHEN k%11=0 THEN 'legacy' ELSE 'complete' END,n%97=0,CASE WHEN n%97=0 THEN 500 END,
    ${kind === "import" ? "0.001*(n%10)" : "CASE WHEN k%5=0 THEN 0.002*(n%9) END"},
    ${kind === "import" ? "'USD'" : "CASE WHEN k%5=0 THEN 'USD' END"},
    ${kind === "import" ? "'historical-api-price'" : "CASE WHEN k%5=0 THEN 'home-charge' ELSE 'unpriced' END"}
  FROM generate_series(1,${count}) n
  CROSS JOIN LATERAL (SELECT n%${kind === "import" ? 12 : 6} AS k) p
  CROSS JOIN LATERAL (SELECT ${kind === "home" ? "$6" : "$3"}::timestamptz + (n::double precision/${count})
    * (${kind === "home" ? "$7" : "$4"}::timestamptz-${kind === "home" ? "$6" : "$3"}::timestamptz) AS at) g`;

async function connect() {
  const client = new pg.Client({ connectionString: scoped.toString() });
  await client.connect();
  return client;
}

async function load() {
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await historySchemaFixture(admin, schema);
  await admin.end();
  const db = await connect();
  try {
    await migrateModelHistory(db);
    await homeMetadataFixture(db);
    const now = Date.now();
    const to = new Date(now - 30 * 60_000).toISOString();
    const poolId = (await digest(pool)).slice(0, 16);
    const home = await digest("home-local-v1");
    const imported = await digest("fixture-import");
    const visible = (await reference(home, "account", "fixture-native"))!;
    const hidden = (await reference(home, "account", "fixture-private"))!;
    const person = await digest("fixture-person-0");
    await db.query('INSERT INTO "user" VALUES (7,$1)', [
      await backendUserName("fixture-person-0", pool),
    ]);
    // History written before the rollups' triggers existed, as production's import was.
    for (const trigger of ["basalt_model_usage_rollup", "basalt_model_usage_people_rollup"])
      await db.query(`ALTER TABLE basalt_model_requests DISABLE TRIGGER ${trigger}`);
    const span = (days: number, endDays = 0) => [
      new Date(Date.parse(to) - days * 86_400_000).toISOString(),
      new Date(Date.parse(to) - endDays * 86_400_000).toISOString(),
    ];
    await db.query(insertRows(importRows, "import"), [poolId, imported, ...span(185, 2)]);
    await db.query(insertRows(homeRows, "home"), [
      poolId,
      home,
      visible,
      hidden,
      person,
      ...span(30),
    ]);
    for (const trigger of ["basalt_model_usage_rollup", "basalt_model_usage_people_rollup"])
      await db.query(`ALTER TABLE basalt_model_requests ENABLE ALWAYS TRIGGER ${trigger}`);
    await db.query("ANALYZE basalt_model_requests");
    for (const target of ["v15", "v16"] as const) {
      const planned = await planUsageRollup(db, target);
      for (;;) if ((await runUsageRollup(db, planned.plan, 30_000)).status === "complete") break;
    }
    // Every settled hour counted, as the pool's tick keeps them: Home's count equals its captured requests.
    await db.query(
      `INSERT INTO basalt_model_capture_hours (pool,hour,usage_requests,uncaptured_requests,checked_at)
       SELECT pool,hour,sum(requests)::int,0,hour+interval '3 hours' FROM basalt_model_usage_people_hourly
       WHERE pool=$1 AND source=$2::character(64) AND hour < date_trunc('hour',now()-interval '2 hours','UTC')
       GROUP BY pool,hour`,
      [poolId, home],
    );
    // Capture's position five minutes before the end, as a pool whose capture runs every five.
    const position = new Date(Date.parse(to) - 5 * 60_000).toISOString();
    await db.query(
      `INSERT INTO basalt_model_requests (id,source,source_record,timestamp,timestamp_exact,pool,
        account,attribution,provider,model,token_quality,failed,cost_basis)
       VALUES ($1,$2,$3,$4,to_char($4::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US')||'000Z',
        $5,$6,'key-at-capture','fixture-lab','fixture-model-0','complete',false,'unpriced')`,
      [
        await digest(JSON.stringify([home, await digest(JSON.stringify(["usage", "1"]))])),
        home,
        await digest(JSON.stringify(["usage", "1"])),
        position,
        poolId,
        visible,
      ],
    );
    await db.query(
      `INSERT INTO basalt_model_history_cursor
        (source,forward_id,backfill_upper,backfill_id,backfill_complete,sweep_id,sweep_upper)
        VALUES ($1,1,1,1,true,0,0)`,
      [home],
    );
    for (const table of [
      "basalt_model_requests",
      "basalt_model_usage_hourly",
      "basalt_model_usage_people_hourly",
      "basalt_model_capture_hours",
    ])
      await db.query(`ANALYZE ${table}`);
    const groups = (
      await db.query(
        `SELECT (SELECT count(*) FROM basalt_model_usage_people_hourly WHERE pool=$1)::int AS v16,
          (SELECT count(*) FROM basalt_model_usage_hourly WHERE pool=$1)::int AS v15,
          (SELECT count(*) FROM basalt_model_requests WHERE pool=$1)::int AS requests`,
        [poolId],
      )
    ).rows[0];
    const authority = {
      canManage: true,
      mappingProven: true,
      accounts: [
        { account: "saved-native", history: [visible] },
        { account: null, history: [hidden] },
      ],
    };
    writeFileSync(stateFile, JSON.stringify({ to, authority, groups }, null, 2));
    console.info("AT_SIZE_LOADED", JSON.stringify({ to, groups, importRows, homeRows }));
  } finally {
    await db.end();
  }
}

type Node = Record<string, unknown> & { Plans?: Node[] };
/** Rows each table's scans returned plus the rows their filters removed, across every loop. */
function tableRows(plan: Node, into: Map<string, number> = new Map()) {
  const relation = plan["Relation Name"];
  if (typeof relation === "string") {
    const loops = Number(plan["Actual Loops"] ?? 1);
    const read =
      (Number(plan["Actual Rows"] ?? 0) + Number(plan["Rows Removed by Filter"] ?? 0)) * loops;
    into.set(relation, (into.get(relation) ?? 0) + read);
  }
  for (const child of plan.Plans ?? []) tableRows(child, into);
  return into;
}
/** The plan's nodes by their own time (total less their children's), for where a statement spends it. */
function selfTimes(plan: Node, into: { node: string; ms: number; rows: number }[] = []) {
  const loops = Number(plan["Actual Loops"] ?? 1);
  const total = Number(plan["Actual Total Time"] ?? 0) * loops;
  const children = (plan.Plans ?? []).reduce(
    (sum, child) =>
      sum + Number(child["Actual Total Time"] ?? 0) * Number(child["Actual Loops"] ?? 1),
    0,
  );
  into.push({
    node: `${plan["Node Type"]}${plan["Relation Name"] ? ` ${plan["Relation Name"]}` : ""}${plan["CTE Name"] ? ` ${plan["CTE Name"]}` : ""}${plan.Strategy ? ` ${plan.Strategy}` : ""}`,
    ms: Math.round((total - children) * 10) / 10,
    rows: Number(plan["Actual Rows"] ?? 0) * loops,
  });
  for (const child of plan.Plans ?? []) selfTimes(child, into);
  return into;
}

const explainable = (text: string) =>
  /^\s*(WITH|SELECT|\/\*)/i.test(text) && !/set_config\('statement_timeout',\$1/.test(text);

async function measure() {
  const state = JSON.parse(readFileSync(stateFile, "utf8")) as { to: string; authority: unknown };
  const bounds = summaryRange({ kind: "days", days: 90 }, Date.parse(state.to));
  const input = {
    pool,
    from: bounds.from,
    to: bounds.to,
    by: "provider",
    authority: state.authority,
  };
  const prices = async () => ({ prices: summaryPrices, issues: [] });
  const db = await connect();
  const stats = await connect();
  const tuples = async () => {
    await stats.query("SELECT pg_stat_clear_snapshot()");
    const row = (
      await stats.query(
        "SELECT tup_returned::bigint AS r, tup_fetched::bigint AS f FROM pg_stat_database WHERE datname=current_database()",
      )
    ).rows[0]!;
    return { returned: Number(row.r), fetched: Number(row.f) };
  };
  const report: unknown[] = [];
  try {
    for (let run = 0; run < runs; run++) {
      for (const explain of [false, true]) {
        let step: HistoryReadStep | "settings" = "settings";
        const statements: {
          step: string;
          ms: number;
          tables?: Record<string, number>;
          top?: unknown;
        }[] = [];
        const timed: HistoryDatabase = {
          query: async (text, values) => {
            if (explain && explainable(text)) {
              const plan = (
                await db.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, values)
              ).rows[0]!["QUERY PLAN"][0];
              statements.push({
                step,
                ms: Math.round(Number(plan["Execution Time"])),
                tables: Object.fromEntries(tableRows(plan.Plan)),
                top: selfTimes(plan.Plan)
                  .sort((a, b) => b.ms - a.ms)
                  .slice(0, 8),
              });
              return db.query(text, values);
            }
            const started = performance.now();
            try {
              return await db.query(text, values);
            } finally {
              if (!explain) statements.push({ step, ms: Math.round(performance.now() - started) });
            }
          },
        };
        await db.query("SELECT pg_stat_force_next_flush()");
        const before = await tuples();
        const started = performance.now();
        await poolUsageSummary(timed, input, prices, Date.parse(bounds.to) + 1_000, (next) => {
          step = next;
        });
        const ms = Math.round(performance.now() - started);
        await db.query("SELECT pg_stat_force_next_flush()");
        const after = await tuples();
        const entry = {
          run,
          explain,
          ms,
          statements: statements.length,
          tuples: after.returned - before.returned + after.fetched - before.fetched,
          steps: statements,
        };
        report.push(entry);
        console.info(
          "AT_SIZE_READ",
          JSON.stringify(
            explain ? entry : { ...entry, steps: statements.map((s) => `${s.step}:${s.ms}`) },
          ),
        );
      }
    }
  } finally {
    await db.end();
    await stats.end();
  }
  writeFileSync(
    process.env.AT_SIZE_REPORT ?? "summary-at-size.report.json",
    JSON.stringify(report, null, 2),
  );
}

/**
 * Interleaved pairs of the same read: this checkout's summary against AT_SIZE_BASE's (a copy of
 * another commit's summary.ts), alternating which runs first, for a paired difference.
 */
async function pairs() {
  const state = JSON.parse(readFileSync(stateFile, "utf8")) as { to: string; authority: unknown };
  const bounds = summaryRange({ kind: "days", days: 90 }, Date.parse(state.to));
  const input = {
    pool,
    from: bounds.from,
    to: bounds.to,
    by: "provider",
    authority: state.authority,
  };
  const prices = async () => ({ prices: summaryPrices, issues: [] });
  const base = (await import(process.env.AT_SIZE_BASE!)) as {
    poolUsageSummary: typeof poolUsageSummary;
  };
  const db = await connect();
  const read = async (summary: typeof poolUsageSummary) => {
    let step = "";
    let figures = 0;
    const timed: HistoryDatabase = {
      query: async (text, values) => {
        const started = performance.now();
        try {
          return await db.query(text, values);
        } finally {
          if (step === "figures") figures += performance.now() - started;
        }
      },
    };
    const started = performance.now();
    await summary(timed, input, prices, Date.parse(bounds.to) + 1_000, (next) => {
      step = next;
    });
    return { ms: performance.now() - started, figures };
  };
  const rows: {
    pair: number;
    base: { ms: number; figures: number };
    head: { ms: number; figures: number };
  }[] = [];
  try {
    for (let pair = 0; pair < runs; pair++) {
      const first = pair % 2 === 0;
      const a = first ? await read(base.poolUsageSummary) : undefined;
      const head = await read(poolUsageSummary);
      const b = a ?? (await read(base.poolUsageSummary));
      rows.push({ pair, base: b, head });
    }
  } finally {
    await db.end();
  }
  writeFileSync(
    process.env.AT_SIZE_REPORT ?? "summary-at-size.pairs.json",
    JSON.stringify(rows, null, 2),
  );
  const interval = (pick: (row: (typeof rows)[number]) => number) => {
    const values = rows.map(pick);
    const means: number[] = [];
    for (let i = 0; i < 2_000; i++) {
      let sum = 0;
      for (let j = 0; j < values.length; j++)
        sum += values[Math.floor(Math.random() * values.length)]!;
      means.push(sum / values.length);
    }
    means.sort((x, y) => x - y);
    const mean = values.reduce((x, y) => x + y, 0) / values.length;
    return { mean: Math.round(mean), low: Math.round(means[50]!), high: Math.round(means[1_949]!) };
  };
  const median = (values: number[]) =>
    [...values].sort((x, y) => x - y)[Math.floor(values.length / 2)]!;
  console.info(
    "AT_SIZE_PAIRS",
    JSON.stringify({
      pairs: rows.length,
      baseMs: Math.round(median(rows.map((row) => row.base.ms))),
      headMs: Math.round(median(rows.map((row) => row.head.ms))),
      baseFiguresMs: Math.round(median(rows.map((row) => row.base.figures))),
      headFiguresMs: Math.round(median(rows.map((row) => row.head.figures))),
      readDifference: interval((row) => row.head.ms - row.base.ms),
      figuresDifference: interval((row) => row.head.figures - row.base.figures),
    }),
  );
}

if (process.env.AT_SIZE_PHASE === "load") await load();
else if (process.env.AT_SIZE_PHASE === "measure") await measure();
else if (process.env.AT_SIZE_PHASE === "pairs") await pairs();
else throw new Error("Set AT_SIZE_PHASE to load, measure or pairs");
