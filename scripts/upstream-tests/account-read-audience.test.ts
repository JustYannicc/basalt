import assert from "node:assert/strict";
import { test } from "node:test";
import { Cause, Effect, Exit, Layer, Option, Redacted, type Scope } from "effect";
import { FetchHttpClient, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { pgliteLayer } from "../../.upstream/packages/fumadb-effect/src/pglite.ts";
import * as sdk from "../../.upstream/packages/sdk/src/core.ts";
import { fullAuthority } from "../../.upstream/packages/authorization/src/contracts/policy.ts";
import { CurrentUserId } from "../../.upstream/apps/hosted/server/src/contracts/auth.ts";
import { CurrentAuthorization } from "../../.upstream/apps/hosted/server/src/contracts/authorization.ts";
import { HostedExecutor } from "../../.upstream/apps/hosted/server/src/contracts/executor.ts";
import { GroupDatabase } from "../../.upstream/apps/hosted/server/src/contracts/groups.ts";
import {
  CurrentOrganization,
  OrganizationId,
  RequireOrganization,
} from "../../.upstream/apps/hosted/server/src/contracts/organization.ts";
import { PoolUsageBackend } from "../../.upstream/apps/hosted/server/src/contracts/pool-usage.ts";
import { AccountResetBackend } from "../../.upstream/apps/hosted/server/src/contracts/account-resets.ts";
import { AccountTargets } from "../../.upstream/apps/hosted/server/src/contracts/account-grants.ts";
import { migrateContributedDepartures } from "../../.upstream/apps/hosted/server/src/implementation/contributed-departure-schema.ts";
import { registerContributedAccountSchema } from "../../.upstream/apps/hosted/server/src/implementation/app-link-schema.ts";
import { observationAccess } from "../../.upstream/apps/hosted/server/src/implementation/account-observation-policy.ts";
import {
  inspectableAccounts,
  requireAccountTargetLive,
} from "../../.upstream/apps/hosted/server/src/implementation/proofs/account-access.ts";
import {
  poolAccountRouting,
  poolRoutingDecisions,
} from "../../.upstream/apps/hosted/server/src/implementation/pool-credit-routing.ts";
import { hostedAccountResetHandlers } from "../../.upstream/apps/hosted/server/src/implementation/account-resets.ts";
import { readAccountTraffic } from "../../.upstream/apps/hosted/server/src/implementation/account-traffic.ts";
import { handleCreditRouting } from "../../src/pool/credit-routing-http.ts";
import { openEnvelope, verifyPoolToken } from "../../src/pool/token.ts";

// Answers about an account follow the account's read rule. A plain member V may use a shared
// account X whose read audience leaves V out: the host must not tell V anything about X's figures
// or state, through credit routing, routing decisions, the reset API or account traffic, and V
// must not spend X's banked resets. Y, readable by everyone, is the control. Real host code and
// SQL; only Home behind the pool Worker, and the Worker's reset replies, are stand-ins.

const key = "ab".repeat(32);
const organization = OrganizationId.make("org_leak");
const owner = `organization:${organization}`;
const pool = sdk.AppId.make("app_pool_leak");
const provider = "prv_claude_leak";
const X = "acc_x_shared_use"; // shared with everyone for use; read audience the default (owners)
const Y = "acc_y_shared_read"; // shared with everyone; read and refresh audience everyone
const Z = "acc_z_personal"; // the organization owner's personal account, linked into the pool
const home = (account: string) => `home-${account}`;

// "viewer" created the pool as an owner and is now a member; "user2" is a member it is shared with.
const people = {
  boss: { member: "m-boss", role: "owner" },
  viewer: { member: "m-viewer", role: "member" },
  user2: { member: "m-user2", role: "member" },
  admin: { member: "m-admin", role: "admin" },
} as const;
type Person = keyof typeof people;

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of [
    'create table member (id text primary key, "organizationId" text, "userId" text, role text)',
    'create table "user" (id text primary key, name text, email text)',
    "create table organization (id text primary key, metadata text)",
    "create table executor_apps (id text primary key, owner text, active_deployment text)",
    "create table hosted_app_access (id text primary key, organization_id text, creator_id text, audience text, revision text)",
    "create table hosted_app_groups (app_id text, group_id text)",
    "create table hosted_groups (id text primary key, organization_id text)",
    "create table hosted_group_members (group_id text, member_id text)",
    "create table hosted_model_bindings (app_id text, authorizer text, pool_id text, subject text)",
    "create table executor_deployments (id text primary key, requirements json)",
    "create table hosted_account_access (account_id text primary key, organization_id text, kind text, personal_user_id text, audience text, creator_id text, revision text default 'rev')",
    "create table hosted_app_account_links (app text, requirement text, subject text, account text, created_at timestamptz, linked_by text)",
    "create table hosted_account_groups (account_id text, group_id text)",
    "create table executor_accounts (id text primary key, owner text, provider text, method text, credential_generation integer, encrypted_credentials bytea)",
    "create table executor_account_acquisitions (account text primary key, owner text, provider text, method text, generation integer, driver text, driver_revision text, revision text, removal jsonb, mirror_ready boolean, mirror_reference bytea)",
    "create table hosted_account_observation_access (account_id text primary key, organization_id text, read_audience jsonb, refresh_audience jsonb, revision text default gen_random_uuid()::text)",
  ])
    yield* sql.unsafe(statement);
  for (const [user, { member, role }] of Object.entries(people)) {
    yield* sql`insert into member values (${member}, ${organization}, ${user}, ${role})`;
    yield* sql`insert into "user" values (${user}, ${user}, ${`${user}@example.invalid`})`;
  }
  yield* sql`insert into organization values (${organization}, ${JSON.stringify({
    basaltPools: {
      [pool]: {
        app: pool,
        owner: "viewer",
        authorization: "executor-app-v1",
        membership: "executor-links-v1",
      },
    },
  })})`;
  yield* sql`insert into executor_apps values (${pool}, ${owner}, 'dpl_pool_leak')`;
  yield* sql`insert into hosted_app_access values (${pool}, ${organization}, 'viewer', 'everyone', 'app-rev')`;
  yield* sql`insert into executor_deployments values ('dpl_pool_leak', ${JSON.stringify({
    accounts: { subscriptions: { scope: "app", provider, cardinality: "many" } },
  })})`;
  for (const account of [X, Y, Z]) {
    yield* sql`insert into executor_accounts values (${account}, ${owner}, ${provider}, 'claude', 1, decode('01','hex'))`;
    yield* sql`insert into executor_account_acquisitions values (${account}, ${owner}, ${provider}, 'claude', 1, 'basalt-home', 'driver-one', ${`binding-${account}`}, null, true, null)`;
    yield* sql`insert into hosted_app_account_links values (${pool}, 'subscriptions', null, ${account}, now(), 'boss')`;
  }
  yield* sql`insert into hosted_account_access (account_id, organization_id, kind, personal_user_id, audience, creator_id)
    values (${X}, ${organization}, 'shared', null, 'everyone', 'boss'),
           (${Y}, ${organization}, 'shared', null, 'everyone', 'boss'),
           (${Z}, ${organization}, 'personal', 'boss', null, 'boss')`;
  // X keeps the default read audience (no row: owners). Y lets everyone read and refresh.
  yield* sql`insert into hosted_account_observation_access (account_id, organization_id, read_audience, refresh_audience)
    values (${Y}, ${organization}, '{"kind":"everyone"}'::jsonb, '{"kind":"everyone"}'::jsonb)`;
  yield* migrateContributedDepartures;
  registerContributedAccountSchema(sql);
});

/** The account traffic the stand-in executor was asked for, by every read in the test. */
const trafficAsked: string[][] = [];

/** The executor capabilities these reads use: transactions, Home sources and account traffic. */
const executor = (sql: SqlClient.SqlClient) => ({
  [sdk.StorageHost]: {
    transaction: sql.withTransaction,
    read: (_tables: unknown, work: unknown) => work,
  },
  [sdk.AccountAcquisitionHost]: {
    source: ({ account }: { account: string }) =>
      Effect.sync(() => {
        const binding = sdk.AccountAcquisitionBinding.make({
          account: sdk.AccountId.make(account),
          owner: sdk.OwnerId.make(owner),
          provider: sdk.ProviderId.make(provider),
          method: "claude",
          generation: 1,
          driver: "basalt-home",
          driverRevision: "driver-one",
          revision: `binding-${account}`,
          removal: null,
        });
        return {
          binding,
          source: { kind: "driver", id: "basalt-home", version: "driver-one" },
          hostReference: Redacted.make(home(account)),
          current: Effect.succeed(binding),
        };
      }),
  },
  [sdk.AccountTrafficHost]: {
    read: ({ accounts }: { accounts: readonly string[] }) =>
      Effect.sync(() => {
        trafficAsked.push([...accounts].sort());
        return accounts.map((account) => ({
          account,
          hours: [{ at: Date.now(), requests: 3, failed: 1 }],
          lastSuccessAt: Date.now(),
        }));
      }),
  },
  apps: { list: () => Effect.die("tool-scoped tokens are not under test") },
});

// ---- Home behind the real pool Worker endpoint ----
const at = "2026-11-29T10:00:00.000Z";
const later = "2026-11-30T18:00:00.000Z";
const routingRow = (use: string, reason: string, eligible: boolean) => ({
  use,
  reason,
  eligible,
  policy: "last_resort",
});
const candidate = (account: string, remainingRatio: number) => ({
  account: home(account),
  eligible: remainingRatio > 0,
  funding: remainingRatio > 0 ? "plan" : "blocked",
  reason: remainingRatio > 0 ? "target-share" : "quota-exhausted",
  quota: {
    remainingRatio,
    windowSeconds: 604_800,
    resetAt: later,
    observedAt: at,
    staleAt: later,
    fiveHour: { remainingRatio: 0.5, resetAt: later, mode: "rolling" },
  },
  targetBurnRate: 0.01,
  weight: 0.25,
  projectedEmptyAt: later,
  emptyProjection: "estimated",
});
const homeClient = {
  allPoolGroups: async () => [{ id: 7, channel_name: `signalbox-pool-${pool}`, disabled: false }],
  data: async (path: string) => {
    if (path === "/channel-groups/7/usage-credit-routing")
      return {
        usageCreditPolicy: "last_resort",
        accountSelectionPolicy: "reset_aware",
        accounts: {
          [home(X)]: routingRow("exhausted", "quota_exhausted", false),
          [home(Y)]: routingRow("plan", "plan_available", true),
          [home(Z)]: routingRow("credits", "credits_only", true),
        },
      };
    if (path === "/channel-groups/7") return { channel_group: { updated_at: at } };
    if (path.startsWith("/channel-groups/7/routing-decisions"))
      return {
        retention: { persistence: "runtime", from: at, through: at, truncated: false },
        next: null,
        current: [],
        capacity: [],
        decisions: [
          {
            id: "decision-1",
            at,
            model: "claude-opus",
            configuredStrategy: "quota-deadline",
            effectiveStrategy: "quota-deadline",
            mode: "forecast-paced",
            reason: "deadline-budget",
            forecast: null,
            targetThrough: null,
            candidates: [candidate(X, 0.03), candidate(Y, 0.6), candidate(Z, 0.4)],
            chosenAccount: home(Y),
            outcome: "admitted",
            attempts: [{ account: home(Y), outcome: "admitted" }],
          },
        ],
      };
    throw new Error(`unexpected Home read ${path}`);
  },
};

/** Which accounts the host sent the Worker, and the real Worker's answer. */
const worker = () => {
  const seen: string[][] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = JSON.parse(await request.clone().text()) as { envelope: string };
    const payload = (await openEnvelope(key, "sbs1", body.envelope)) as {
      accounts?: { account: string }[];
    };
    seen.push((payload.accounts ?? []).map((entry) => entry.account).sort());
    return handleCreditRouting(request, { home: homeClient as never, signingKey: key });
  };
  return { seen, fetch };
};

/** Run as `user`, with the request context a browser session carries. */
const as = <A, E, R>(
  user: Person,
  sql: SqlClient.SqlClient,
  work: Effect.Effect<A, E, R>,
  fetch?: typeof globalThis.fetch,
) =>
  work.pipe(
    Effect.provideService(HostedExecutor, Effect.succeed(executor(sql) as never)),
    Effect.provideService(GroupDatabase, Effect.succeed(sql)),
    Effect.provideService(CurrentUserId, user),
    Effect.provideService(CurrentOrganization, {
      organization,
      owner: sdk.OwnerId.make(owner),
      role: people[user].role,
    }),
    Effect.provideService(CurrentAuthorization, fullAuthority),
    Effect.provideService(PoolUsageBackend, {
      origin: "https://pool.example.invalid",
      key: Redacted.make(key),
    }),
    Effect.provideService(AccountResetBackend, {
      origin: "https://pool.example.invalid",
      key: Redacted.make(key),
    }),
    Effect.provideService(
      FetchHttpClient.Fetch,
      fetch ?? (async () => assert.fail("no Worker call expected")),
    ),
  );

const tagOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return "ok";
  const error = Cause.findErrorOption(exit.cause);
  return Option.isSome(error) ? (error.value as { _tag: string })._tag : "defect";
};

const run = <A, E>(body: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      return yield* body(sql);
    }).pipe(Effect.scoped, Effect.provide(pgliteLayer())),
  );

test("fixture: the two rules split for a member on X only, and agree elsewhere", async () => {
  const rows = await run((sql) =>
    Effect.gen(function* () {
      const decide = (user: Person, account: string) =>
        as(
          user,
          sql,
          Effect.gen(function* () {
            const read = (yield* observationAccess(sdk.AccountId.make(account))).canInspect;
            const listed = yield* inspectableAccounts([sdk.AccountId.make(account)]);
            return { user, account, read, use: listed.includes(sdk.AccountId.make(account)) };
          }),
        ).pipe(
          Effect.catchTag("OrganizationForbidden", () =>
            Effect.succeed({ user, account, read: false, use: false }),
          ),
        );
      const out = [];
      for (const user of ["viewer", "user2", "admin", "boss"] as const)
        for (const account of [X, Y, Z]) out.push(yield* decide(user, account));
      return out;
    }),
  );
  for (const row of rows)
    assert.equal(
      !row.read && row.use,
      (row.user === "viewer" || row.user === "user2") && row.account === X,
      JSON.stringify(row),
    );
});

/** Build a handler group whose route needs are met per call below, not at build time. */
const buildGroup: (layer: unknown) => Effect.Effect<unknown, never, Scope.Scope> =
  Layer.build as never;

/** The reset API's handlers, called as its router would, with `fetch` as the pool Worker. */
const resets = (sql: SqlClient.SqlClient, fetch: typeof globalThis.fetch) =>
  Effect.gen(function* () {
    // The handlers' route middleware must exist to build the group; each call below provides
    // what the middleware would.
    const built = yield* buildGroup(
      Layer.provide(
        hostedAccountResetHandlers,
        Layer.mergeAll(
          requireAccountTargetLive,
          Layer.succeed(RequireOrganization, ((app: unknown) => app) as never),
        ),
      ),
    );
    const group = [
      ...(built as unknown as { mapUnsafe: Map<unknown, unknown> }).mapUnsafe.values(),
    ].find((value) =>
      (value as { handlers?: Map<string, unknown> })?.handlers?.has?.("credits"),
    ) as { handlers: Map<string, { handler: (input: unknown) => Effect.Effect<unknown> }> };
    return (user: Person, account: string, name: "credits" | "attempt" | "use") => {
      const target = { account: sdk.AccountId.make(account) };
      const call = group.handlers
        .get(name)!
        .handler({
          params: { organization: "org_leak", pool, account: target.account },
          payload:
            name === "use"
              ? { creditId: "credit-1", requestId: "4f8c1e8a-1b2c-4d3e-8f90-123456789abc" }
              : undefined,
        })
        .pipe(
          Effect.flatMap((response) =>
            Effect.promise(() => HttpServerResponse.toWeb(response as never).json()),
          ),
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://host.example.invalid/reset", { method: "POST" }),
            ),
          ),
        );
      return Effect.exit(
        as(
          user,
          sql,
          name === "use"
            ? Effect.provideService(call, AccountTargets.use, target)
            : Effect.provideService(call, AccountTargets.inspect, target),
          fetch,
        ),
      ).pipe(Effect.map(tagOf));
    };
  });

const resetWorker = () => {
  const paths: string[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const bearer = request.headers.get("authorization")?.replace(/^Bearer /u, "") ?? "";
    assert.ok(await verifyPoolToken(key, bearer), "the host signs its reset calls");
    const path = new URL(request.url).pathname;
    paths.push(path);
    if (path.endsWith("/resets"))
      return Response.json({
        provider: "claude",
        observedAt: at,
        available: 2,
        credits: [
          {
            id: "credit-1",
            type: "cedar_ember",
            remaining: 2,
            expiresAt: later,
            usableNow: true,
            requiresLimit: false,
            clears: ["seven_day"],
          },
        ],
      });
    if (path.endsWith("/resets/attempt")) return Response.json(null);
    if (path.endsWith("/resets/use"))
      return Response.json({
        requestId: "4f8c1e8a-1b2c-4d3e-8f90-123456789abc",
        outcome: "reset",
        cooldownCleared: true,
        usageRefreshQueued: true,
      });
    return Response.json({ error: "not_found" }, { status: 404 });
  };
  return { paths, fetch };
};

test("account-resets: the pool owner may not spend a banked reset of an account they may not read", async () => {
  const { spent, paths } = await run((sql) =>
    Effect.gen(function* () {
      const { paths, fetch } = resetWorker();
      const call = yield* resets(sql, fetch);
      return { spent: yield* call("viewer", X, "use"), paths };
    }),
  );
  assert.equal(spent, "OrganizationForbidden");
  assert.deepEqual(paths, [], "nothing about X reaches the pool");
});

test("account-resets: the pool owner may not read the reset credits or attempt of an account they may not read", async () => {
  const result = await run((sql) =>
    Effect.gen(function* () {
      const { paths, fetch } = resetWorker();
      const call = yield* resets(sql, fetch);
      return {
        credits: yield* call("viewer", X, "credits"),
        attempt: yield* call("viewer", X, "attempt"),
        // The same answer as for someone who isn't the pool owner at all.
        user2: yield* call("user2", X, "credits"),
        paths,
      };
    }),
  );
  assert.deepEqual(result, {
    credits: "OrganizationForbidden",
    attempt: "OrganizationForbidden",
    user2: "OrganizationForbidden",
    paths: [],
  });
});

test("account-resets: the pool owner still reads and spends the resets of an account they may read", async () => {
  const result = await run((sql) =>
    Effect.gen(function* () {
      const { paths, fetch } = resetWorker();
      const call = yield* resets(sql, fetch);
      return {
        credits: yield* call("viewer", Y, "credits"),
        spent: yield* call("viewer", Y, "use"),
        paths,
      };
    }),
  );
  assert.equal(result.credits, "ok");
  assert.equal(result.spent, "ok");
  assert.deepEqual(result.paths, [
    `/pool/v1/accounts/${home(Y)}/resets`,
    `/pool/v1/accounts/${home(Y)}/resets/use`,
  ]);
});

test("account-resets: spending a banked reset also needs the account's refresh rule", async () => {
  const result = await run((sql) =>
    Effect.gen(function* () {
      yield* sql`update hosted_account_observation_access
        set refresh_audience = '{"kind":"owners"}'::jsonb where account_id = ${Y}`;
      const { paths, fetch } = resetWorker();
      const call = yield* resets(sql, fetch);
      return {
        credits: yield* call("viewer", Y, "credits"),
        spent: yield* call("viewer", Y, "use"),
        paths,
      };
    }),
  );
  assert.deepEqual(result, {
    credits: "ok",
    spent: "OrganizationForbidden",
    paths: [`/pool/v1/accounts/${home(Y)}/resets`],
  });
});

test("pool-credit-routing poolAccountRouting: a member is not told the routing state of an account they may not read", async () => {
  const result = await run((sql) =>
    Effect.gen(function* () {
      const { seen, fetch } = worker();
      const answer = (yield* as("user2", sql, poolAccountRouting(pool), fetch)) as {
        accounts: Record<string, unknown>;
      };
      return { seen, accounts: Object.keys(answer.accounts).sort() };
    }),
  );
  assert.deepEqual(result.seen, [[Y]], "only the readable account is sent to the pool");
  assert.deepEqual(result.accounts, [Y]);
});

test("pool-credit-routing poolRoutingDecisions: the pool owner sees no figures of an account they may not read", async () => {
  const result = await run((sql) =>
    Effect.gen(function* () {
      const { seen, fetch } = worker();
      const answer = yield* as("viewer", sql, poolRoutingDecisions(pool), fetch);
      const candidates: readonly { readonly account: string | null; readonly quota?: unknown }[] =
        answer?.decisions[0]?.candidates ?? [];
      return { seen, candidates };
    }),
  );
  assert.deepEqual(result.seen, [[Y]]);
  assert.equal(
    result.candidates.some((entry) => entry.account === X),
    false,
    JSON.stringify(result.candidates),
  );
  assert.ok(result.candidates.some((entry) => entry.account === Y && entry.quota !== undefined));
});

test("pool-credit-routing poolAccountRouting: an organization owner still gets every account's routing state", async () => {
  const result = await run((sql) =>
    Effect.gen(function* () {
      const { seen, fetch } = worker();
      const answer = yield* as("boss", sql, poolAccountRouting(pool), fetch);
      return { seen, accounts: Object.keys(answer?.accounts ?? {}).sort() };
    }),
  );
  assert.deepEqual(result.seen, [[X, Y, Z].sort()]);
  assert.deepEqual(result.accounts, [X, Y, Z].sort());
});

test("account-traffic readAccountTraffic: a member is not told the traffic of an account they may not read", async () => {
  trafficAsked.length = 0;
  const answer = await run((sql) =>
    as("user2", sql, readAccountTraffic([sdk.AccountId.make(X), sdk.AccountId.make(Y)])),
  );
  assert.deepEqual(trafficAsked, [[Y]]);
  assert.deepEqual(
    answer.accounts.map((entry) => entry.account),
    [Y],
  );
});

test("account-traffic readAccountTraffic: an organization owner still gets every account's traffic", async () => {
  trafficAsked.length = 0;
  const answer = await run((sql) =>
    as("boss", sql, readAccountTraffic([sdk.AccountId.make(X), sdk.AccountId.make(Y)])),
  );
  assert.deepEqual(trafficAsked, [[X, Y].sort()]);
  assert.deepEqual(answer.accounts.map((entry) => entry.account).sort(), [X, Y].sort());
});
