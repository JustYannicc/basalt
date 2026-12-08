import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PgClient } from "@effect/sql-pg";
import { Console, Effect, Exit, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import pg from "pg";
import { GroupDatabase } from "../../.upstream/apps/hosted/server/src/contracts/groups.ts";
import {
  poolOwnershipLine,
  readPoolPopulation,
  reportPoolOwnership,
} from "../../.upstream/apps/hosted/cloud/src/infrastructure/pool-ownership-report.ts";
import { postgresUrl } from "./org-lock-postgres-fixture.ts";

/**
 * Every table the hourly job reads, with only the columns it reads. Only the ownership report's
 * two: a job that read any other table would fail its read here.
 */
const tables = [
  "create table organization (id text primary key, metadata text)",
  "create table executor_apps (id text primary key, owner text, copied_from json)",
];
const source = "https://github.com/JustYannicc/basalt/tree/main/apps/pool";
// The catalog's copy and a person's default pool: the same source under two names.
const poolCopy = JSON.stringify({ reference: source, name: "basalt-pool", commit: null });
const defaultPool = JSON.stringify({ reference: source, name: "Basalt pool", commit: null });
const record = (...apps: string[]) =>
  JSON.stringify({
    secret: "never-in-a-line",
    basaltPools: Object.fromEntries(
      apps.map((app) => [app, { app, membership: "executor-links-v1" }]),
    ),
  });

async function withReportDatabase(
  work: (context: { admin: pg.Client; locker: pg.Client; schema: string }) => Promise<void>,
) {
  const url = postgresUrl();
  const schema = `ownership_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client({ connectionString: url });
  const locker = new pg.Client({ connectionString: url });
  await Promise.all([admin.connect(), locker.connect()]);
  try {
    await admin.query(`create schema ${schema}`);
    await admin.query(`set search_path = ${schema}`);
    for (const statement of tables) await admin.query(statement);
    await work({ admin, locker, schema });
  } finally {
    await locker.query("rollback").catch(() => {});
    await admin.query(`drop schema if exists ${schema} cascade`);
    await Promise.all([admin.end(), locker.end()]);
  }
}

const clientOn = (schema: string, url = postgresUrl()) =>
  ManagedRuntime.make(
    PgClient.layer({
      url: Redacted.make(url),
      maxConnections: 2,
      startupParameters: { search_path: schema },
      prepare: false,
    }),
  );

/** One run of the hourly job, with every line it writes. */
async function jobLines(schema: string, url = postgresUrl()) {
  const runtime = clientOn(schema, url);
  const lines: string[] = [];
  const captured: Console.Console = {
    ...globalThis.console,
    info: (...args) => void lines.push(args.join(" ")),
  };
  try {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* reportPoolOwnership.pipe(
          Effect.provideService(GroupDatabase, Effect.succeed(sql)),
          Effect.provideService(Console.Console, captured),
        );
      }),
    );
  } finally {
    await runtime.dispose();
  }
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** One run of the hourly job whose database service cannot give a connection. */
async function jobLinesWithoutConnection() {
  const lines: string[] = [];
  const captured: Console.Console = {
    ...globalThis.console,
    info: (...args) => void lines.push(args.join(" ")),
  };
  await Effect.runPromise(
    reportPoolOwnership.pipe(
      // A database service that cannot connect at all.
      Effect.provideService(GroupDatabase, Effect.die("no connection") as never),
      Effect.provideService(Console.Console, captured),
    ),
  );
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** The job's lines without what changes every run: its id and its snapshot. */
const stable = (lines: ReadonlyArray<Record<string, unknown>>) =>
  lines.map(({ run: _run, snapshot: _snapshot, ...line }) => line);
const failed = {
  inventory: "pool-ownership-v1",
  complete: false,
  reason: "query_failed",
  migrationGo: false,
};

test("each run of the hourly job writes the ownership report's one line and nothing else", async () => {
  await withReportDatabase(async ({ admin, schema }) => {
    await admin.query("insert into organization values ('org_a', $1)", [record("app_a")]);
    await admin.query("insert into executor_apps values ('app_a', 'organization:org_a', null)");
    const [first, second] = [await jobLines(schema), await jobLines(schema)];
    for (const lines of [first, second]) {
      assert.equal(lines.length, 1);
      const [line] = lines;
      assert.ok(line);
      assert.equal(line.inventory, "pool-ownership-v1");
      assert.equal(line.complete, true);
      assert.equal((line.counts as { owned: number }).owned, 1);
      assert.equal(typeof line.snapshot, "string");
    }
    // Each run has its own id.
    assert.notEqual(first[0]?.run, second[0]?.run);
  });
});

test("the population report counts every pair a pool token can name by the check's own rule", async () => {
  await withReportDatabase(async ({ admin }) => {
    for (const [id, metadata] of [
      ["org_a", record("app_a")],
      // A record may name anything: it is classified as it stands, never validated.
      ["org_b", record("app_gone", "acceptance-pool")],
      ["org_c", record("app_c")],
      ["org_x", "{}"],
      ["org_d", "{}"],
      // Records whose app is not an id can match no pool a token names: no pair.
      [
        "org_e",
        JSON.stringify({ basaltPools: { n: { app: 5 }, o: { app: { x: 1 } }, e: { app: "" } } }),
      ],
    ])
      await admin.query("insert into organization values ($1, $2)", [id, metadata]);
    for (const [id, owner, copied] of [
      ["app_a", "organization:org_a", null],
      // Recorded by org_c, owned by org_x: foreign to the one, unrecorded for the other.
      ["app_c", "organization:org_x", null],
      // Pool apps no record names, found by their copy origin.
      ["app_p", "organization:org_d", poolCopy],
      ["app_q", "organization:org_gone", poolCopy],
      ["app_r", "organization:org_d", defaultPool],
      // A pool app no organization owns: no organization's token can name it.
      ["app_u", "user:someone", poolCopy],
      // Not a pool app and recorded by nobody: outside the population.
      [
        "app_other",
        "organization:org_a",
        JSON.stringify({ reference: "x", name: "basalt-pool", commit: null }),
      ],
    ])
      await admin.query("insert into executor_apps values ($1, $2, $3)", [id, owner, copied]);
    const lines = await jobLines(await schemaOf(admin));
    const [line] = lines;
    assert.ok(line, "the report wrote no line");
    assert.equal(line.complete, true);
    assert.equal(line.pairs, 8);
    assert.deepEqual(line.counts, {
      owned: 1,
      "organization-missing": 1,
      "deleted-pool": 2,
      "foreign-owner": 1,
      "no-record": 3,
      "invalid-metadata": 0,
    });
    // No read of the database can show these two; the line says so instead of counting 0.
    assert.deepEqual(line.notObservable, ["cleared-association", "other-organization"]);
    assert.deepEqual(
      new Set(
        (line.refusing as Array<{ pool: string; shape: string }>).map(
          (entry) => `${entry.pool} ${entry.shape}`,
        ),
      ),
      new Set([
        "app_gone deleted-pool",
        "acceptance-pool deleted-pool",
        "app_c foreign-owner",
        "app_c no-record",
        "app_p no-record",
        "app_r no-record",
      ]),
    );
    assert.equal(line.refusingOmitted, 0);
    assert.equal(line.invalidMetadataOrganizations, 0);
    // The job's only line, and it never carries metadata.
    assert.equal(lines.length, 1);
    assert.doesNotMatch(JSON.stringify(line), /never-in-a-line|basaltPools/u);
  });
});

test("the population read holds each organization's metadata once, however many pairs it has", async () => {
  await withReportDatabase(async ({ admin, schema }) => {
    const pools = Array.from({ length: 40 }, (_, index) => `app_${index}`);
    await admin.query("insert into organization values ('org_a', $1), ('org_b', $2)", [
      record(...pools),
      record("app_b"),
    ]);
    for (const pool of pools)
      await admin.query("insert into executor_apps values ($1, 'organization:org_a', null)", [
        pool,
      ]);
    const runtime = clientOn(schema);
    try {
      const facts = await runtime.runPromise(
        Effect.gen(function* () {
          return yield* readPoolPopulation(yield* SqlClient.SqlClient);
        }),
      );
      assert.equal(facts.pairs.length, 41);
      assert.deepEqual(
        facts.pairs.filter((pair) => pair.metadata !== null).map((pair) => pair.organization),
        ["org_a", "org_b"],
      );
      // Each pair is still classified against its own organization's records.
      const line = JSON.parse(poolOwnershipLine(Exit.succeed(facts), "run", "snapshot"));
      assert.equal(line.counts.owned, 40);
      assert.equal(line.counts["deleted-pool"], 1);
      // Of the metadata, only its pool records are read.
      for (const pair of facts.pairs)
        assert.doesNotMatch(pair.metadata ?? "", /never-in-a-line|secret/u);
    } finally {
      await runtime.dispose();
    }
  });
});

test("the narrowed metadata classifies every pair as the whole metadata would, in any id order", async () => {
  await withReportDatabase(async ({ admin, schema }) => {
    // Ids whose order differs between collations pin that the read and its window order alike.
    const mixed = ["app_a", "app_B", "app-c", "App_d"];
    for (const [id, metadata] of [
      ["org_m", record(...mixed)],
      ["Org_n", record("app_n")],
      ["org-o", record("app_o")],
      ["org_missing", JSON.stringify({ other: 1 })],
      ["org_null", JSON.stringify({ basaltPools: null })],
      ["org_array", JSON.stringify(["basaltPools"])],
      ["org_text", "not json"],
    ])
      await admin.query("insert into organization values ($1, $2)", [id, metadata]);
    for (const [id, owner] of [
      ...mixed.map((pool) => [pool, "organization:org_m"]),
      ["app_n", "organization:Org_n"],
      ["app_o", "organization:org-o"],
      ["app_x", "organization:org_missing"],
      ["app_y", "organization:org_null"],
      ["app_z", "organization:org_array"],
    ])
      await admin.query("insert into executor_apps values ($1, $2, $3)", [id, owner, poolCopy]);
    const runtime = clientOn(schema);
    try {
      const facts = await runtime.runPromise(
        Effect.gen(function* () {
          return yield* readPoolPopulation(yield* SqlClient.SqlClient);
        }),
      );
      const { rows } = await admin.query("select id, metadata from organization");
      const whole = new Map(rows.map((row) => [row.id as string, row.metadata as string | null]));
      // The same pairs with each organization's whole metadata on every row.
      const reference = {
        ...facts,
        pairs: facts.pairs.map((pair) => ({
          ...pair,
          metadata: whole.get(pair.organization) ?? null,
        })),
      };
      const line = (read: typeof facts) =>
        JSON.parse(poolOwnershipLine(Exit.succeed(read), "run", "snapshot"));
      assert.deepEqual(line(facts), line(reference));
      assert.equal(line(facts).counts.owned, 6);
      assert.equal(line(facts).counts["invalid-metadata"], 1);
    } finally {
      await runtime.dispose();
    }
  });
});

test("a report statement cancelled behind a lock still writes its one line, incomplete", async () => {
  await withReportDatabase(async ({ admin, locker, schema }) => {
    await admin.query("insert into organization values ('org_a', $1)", [record("app_a")]);
    await admin.query("insert into executor_apps values ('app_a', 'organization:org_a', null)");
    // A migration holds the apps table.
    await locker.query("begin");
    await locker.query(`lock table ${schema}.executor_apps in access exclusive mode`);
    const started = Date.now();
    const locked = await jobLines(schema);
    // The report's own lock bound ends the wait, well before its statement bound would.
    assert.ok(Date.now() - started < 2_500, `the report waited ${Date.now() - started} ms`);
    await locker.query("rollback");
    assert.deepEqual(stable(locked), [failed]);
  });
});

test("above its row cap the report still writes an incomplete line", async () => {
  await withReportDatabase(async ({ admin, schema }) => {
    // A record without an app names no pair.
    await admin.query("insert into organization values ('org_a', $1)", [
      JSON.stringify({ basaltPools: { person: { membership: "executor-links-v1" } } }),
    ]);
    // Exactly 1,000 pool apps the organization owns and records nowhere: complete, 50 listed.
    for (let index = 0; index < 1_000; index++)
      await admin.query("insert into executor_apps values ($1, 'organization:org_a', $2)", [
        `app_${index}`,
        poolCopy,
      ]);
    const [full] = await jobLines(schema);
    assert.deepEqual(
      [full.complete, full.pairs, (full.refusing as unknown[]).length, full.refusingOmitted],
      [true, 1_000, 50, 950],
    );
    // Past it the read stops at its cap.
    for (const id of ["app_1000", "app_1001"])
      await admin.query("insert into executor_apps values ($1, 'organization:org_a', $2)", [
        id,
        poolCopy,
      ]);
    const capped = await jobLines(schema);
    assert.equal(capped.length, 1);
    const [line] = capped;
    assert.deepEqual([line.complete, line.reason, line.pairs], [false, "row_cap", 1_001]);
    assert.equal(line.refusing, undefined);
  });
});

test("a database that refuses the connection, or a service that gives none, still gets the report's one line", async () => {
  // Refused at its first statement.
  const refused = await jobLines("public", "postgresql://postgres@127.0.0.1:1/postgres");
  assert.deepEqual(stable(refused), [failed]);
  // No connection at all: the line says it could not read rather than writing nothing.
  const unconnected = await jobLinesWithoutConnection();
  assert.deepEqual(
    unconnected.map(({ run: _run, ...line }) => line),
    [{ ...failed, snapshot: null }],
  );
});

test("metadata the database cannot read as JSON counts as invalid-metadata, and the line still holds no metadata", () => {
  const line = JSON.parse(
    poolOwnershipLine(
      Exit.succeed({
        pairs: [
          {
            organization: "org_a",
            pool: "app_a",
            metadata: "{ not json",
            valid: false,
            owner: "organization:org_a",
            present: true,
          },
        ],
        invalidMetadataOrganizations: 1,
      }),
      "run",
      "snapshot",
    ),
  );
  assert.equal(line.counts["invalid-metadata"], 1);
  assert.equal(line.invalidMetadataOrganizations, 1);
  assert.deepEqual(line.refusing, [{ pool: "app_a", shape: "invalid-metadata" }]);
  assert.doesNotMatch(JSON.stringify(line), /not json/u);
});

/** The schema the admin client's search path names. */
async function schemaOf(admin: pg.Client) {
  const { rows } = await admin.query("select current_schema() as schema");
  return rows[0].schema as string;
}
