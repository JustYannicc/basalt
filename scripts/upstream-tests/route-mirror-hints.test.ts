import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { pgliteLayer } from "../../.upstream/packages/fumadb-effect/src/pglite.ts";
import type { AccountId, AppId } from "../../.upstream/packages/sdk/src/core.ts";
import {
  routeMirrorHints,
  withRouteMirrorHints,
} from "../../.upstream/apps/hosted/server/src/implementation/route-mirror-hints.ts";
import { routePolicyCommands } from "../../.upstream/apps/hosted/server/src/implementation/route-policy-commands.ts";
import { migrateRoutePolicies } from "../../.upstream/apps/hosted/server/src/implementation/route-policy-store.ts";
import {
  homeAccountKeyMirror,
  routeMirrorHintsKey,
} from "../../.upstream/apps/hosted/server/src/implementation/account-key-mirror.ts";
import { openEnvelope } from "../../src/pool/token.ts";

const acc = (id: string) => id as AccountId;
const appId = (id: string) => id as AppId;
const owner = { organization: "org-a", user: "user-a" };
const credential = "acc_cred1";
const device = { account: acc("acc_device1") };
const allow = { route: () => Effect.void, target: () => Effect.void };
const gateway = { select: <A>(settings: A) => Effect.succeed(settings) };
const routeId = (_organization: string, account: string) =>
  Effect.succeed(account === device.account ? "rt_aaaaaaaaaaaaaaaaaaaaaaaaaa" : null);

/** One person who contributes `credential`, in an organization with one pool app. */
const run = <A>(body: (sql: SqlClient.SqlClient) => Effect.Effect<A, unknown, never>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`create table organization (id text primary key, metadata text)`;
      yield* sql`create table "user" (id text primary key, name text)`;
      yield* sql`create table hosted_account_access (account_id text primary key,
        organization_id text not null, creator_id text, kind text not null, personal_user_id text)`;
      yield* sql`create table executor_accounts (id text primary key)`;
      yield* sql`insert into organization values ('org-a', ${JSON.stringify({ basaltPools: { main: { app: "app_pool" } } })})`;
      yield* sql`insert into executor_accounts values ('acc_device1'), ('acc_device2')`;
      yield* sql`insert into hosted_account_access values ('acc_cred1', 'org-a', 'user-a', 'personal', 'user-a')`;
      yield* migrateRoutePolicies;
      return yield* body(sql);
    }).pipe(Effect.provide(pgliteLayer())) as Effect.Effect<A, unknown>,
  );
const rules = (sql: SqlClient.SqlClient) => routePolicyCommands(sql, owner, allow, gateway);
const hints = (sql: SqlClient.SqlClient) => routeMirrorHints(sql, credential, routeId);
const none = { hasRules: false };

test("no rules: the credential is not held", () =>
  run((sql) => Effect.map(hints(sql), (found) => assert.deepEqual(found, none))));

test("only direct rules: the credential is not held", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* rules(sql).save({ target: { kind: "everything" }, route: "direct", origin: "person" });
      yield* rules(sql).save({
        target: { kind: "app", app: appId("app_pool") },
        route: "direct",
        origin: "person",
      });
      assert.deepEqual(yield* hints(sql), none);
    }),
  ));

test("only rules for other apps, other accounts or a workflow: the credential is not held", () =>
  run((sql) =>
    Effect.gen(function* () {
      const write = (target: object, workflow?: string) =>
        rules(sql).save({
          target: target as never,
          route: device,
          origin: "person",
          ...(workflow === undefined ? {} : { workflow }),
        });
      yield* write({ kind: "app", app: appId("app_mail") });
      yield* write({ kind: "account", account: acc("acc_other") });
      yield* write({ kind: "everything" }, "nightly");
      assert.deepEqual(yield* hints(sql), none);
    }),
  ));

test("a teammate's rules never hold this person's credential", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* routePolicyCommands(
        sql,
        { organization: "org-a", user: "user-b" },
        allow,
        gateway,
      ).switchOn({ ...device, exitId: "exit-1", whenDown: "stop" });
      assert.deepEqual(yield* hints(sql), none);
    }),
  ));

test("everything through a route: the route is known at once", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* rules(sql).switchOn({ ...device, exitId: "exit-1", whenDown: "stop" });
      assert.deepEqual(yield* hints(sql), {
        hasRules: true,
        route: { routeId: "rt_aaaaaaaaaaaaaaaaaaaaaaaaaa", owner: "org/org-a/user/user-a" },
      });
    }),
  ));

test("a rule for this account decides alone: direct is decided, even against everything", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* rules(sql).switchOn({ ...device, exitId: "exit-1", whenDown: "stop" });
      yield* rules(sql).save({
        target: { kind: "account", account: acc(credential) },
        route: "direct",
        origin: "person",
      });
      assert.deepEqual(yield* hints(sql), { hasRules: true, route: null });
    }),
  ));

test("a routing rule for a pool app leaves the route undecided until the pool resolves it", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* rules(sql).save({
        target: { kind: "app", app: appId("app_pool") },
        route: device,
        origin: "person",
      });
      const found = yield* hints(sql);
      assert.deepEqual(found, { hasRules: true });
      assert.equal("route" in found, false);
    }),
  ));

test("everything direct but a pool-app rule routing is undecided, never direct", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* rules(sql).save({ target: { kind: "everything" }, route: "direct", origin: "person" });
      yield* rules(sql).save({
        target: { kind: "app", app: appId("app_pool") },
        route: device,
        origin: "person",
      });
      const found = yield* hints(sql);
      assert.deepEqual(found, { hasRules: true });
      assert.equal("route" in found, false);
    }),
  ));

test("the Home mirror sends the hints only when the host supplied them", async () => {
  const key = "ef".repeat(32);
  const sent: Record<string, unknown>[] = [];
  const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const { envelope } = JSON.parse(String(init?.body)) as { envelope: string };
    sent.push((await openEnvelope(key, "sbam1", envelope)) as Record<string, unknown>);
    return new Response(null, { status: 204 });
  }) as typeof globalThis.fetch;
  const { mirror } = homeAccountKeyMirror({
    origin: "https://pool.example.invalid",
    signingKey: Redacted.make(key),
    credential: { type: "typesafe" },
    fields: { token: "token" },
  });
  const context = {
    reference: Redacted.make("ref-1"),
    fields: Redacted.make({ token: "secret-value" }),
    deadline: Date.now() + 10_000,
    signal: new AbortController().signal,
    fetch,
  } as never;
  await mirror(context);
  const hinted = (hints: object) =>
    mirror(Object.assign({ ...(context as object) }, { [routeMirrorHintsKey]: hints }) as never);
  await hinted({ hasRules: true, route: null });
  await hinted({ hasRules: true });
  assert.equal("hasRules" in sent[0]!, false);
  assert.equal("route" in sent[0]!, false);
  assert.deepEqual([sent[1]!.hasRules, sent[1]!.route], [true, null]);
  assert.equal(sent[2]!.hasRules, true);
  assert.equal("route" in sent[2]!, false);
});

// P3's golden fixture, copied unchanged: the field sets the pool expects for each rule setup.
const fixture = JSON.parse(
  readFileSync(new URL("./account-mirror-route.fixture.json", import.meta.url), "utf8"),
) as { cases: { name: string; fields: Record<string, unknown> }[]; routeId: string; owner: string };
const fixtureOwner = { organization: "example-organization", user: "example-user" };

/** The same person and pool as the fixture, with the rules each case names. */
const fixtureRun = (setup: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, unknown, never>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`create table organization (id text primary key, metadata text)`;
      yield* sql`create table "user" (id text primary key, name text)`;
      yield* sql`create table hosted_account_access (account_id text primary key,
        organization_id text not null, creator_id text, kind text not null, personal_user_id text)`;
      yield* sql`create table executor_accounts (id text primary key)`;
      yield* sql`insert into organization values ('example-organization', ${JSON.stringify({ basaltPools: { main: { app: "app_pool" } } })})`;
      yield* sql`insert into executor_accounts values ('acc_device1')`;
      yield* sql`insert into hosted_account_access values ('acc_cred1', 'example-organization', 'example-user', 'personal', 'example-user')`;
      yield* migrateRoutePolicies;
      yield* setup(sql);
      return yield* routeMirrorHints(sql, credential, (_organization, account) =>
        Effect.succeed(account === device.account ? fixture.routeId : null),
      );
    }).pipe(Effect.provide(pgliteLayer())) as Effect.Effect<unknown, unknown>,
  );
const mine = (sql: SqlClient.SqlClient) => routePolicyCommands(sql, fixtureOwner, allow, gateway);
const save = (sql: SqlClient.SqlClient, target: object, route: "direct" | typeof device) =>
  mine(sql).save({ target: target as never, route, origin: "person" });
const setups: Record<string, (sql: SqlClient.SqlClient) => Effect.Effect<unknown, unknown, never>> =
  {
    "host route written at once": (sql) =>
      mine(sql).switchOn({ ...device, exitId: "exit-1", whenDown: "stop" }),
    "owner has rules, account and everything levels say direct": (sql) =>
      Effect.andThen(
        mine(sql).switchOn({ ...device, exitId: "exit-1", whenDown: "stop" }),
        save(sql, { kind: "account", account: acc(credential) }, "direct"),
      ),
    "owner has only pool-app rules and no pool claims it yet": (sql) =>
      save(sql, { kind: "app", app: appId("app_pool") }, device),
    "everything says direct but a pool-app rule routes: route omitted, held": (sql) =>
      Effect.andThen(
        save(sql, { kind: "everything" }, "direct"),
        save(sql, { kind: "app", app: appId("app_pool") }, device),
      ),
    "owner has no routing rule": (sql) => save(sql, { kind: "everything" }, "direct"),
  };

for (const item of fixture.cases) {
  if (item.name === "host without the fields") continue;
  test(`fixture: ${item.name}`, async () => {
    const setup = setups[item.name];
    assert.ok(setup, `a rule setup for "${item.name}"`);
    assert.equal(JSON.stringify(await fixtureRun(setup)), JSON.stringify(item.fields));
  });
}

test("fixture: host without the fields", () => {
  const item = fixture.cases.find((entry) => entry.name === "host without the fields");
  assert.deepEqual(item?.fields, {});
  // The mirror test above shows a context without hints sends neither field.
});

test("hints with the route tables missing send no fields and the mirror succeeds", async () => {
  const sent: Record<string, unknown>[] = [];
  const key = "ab".repeat(32);
  const found = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // No route migration: only the tables the mirror already depended on.
      yield* sql`create table hosted_account_access (account_id text primary key,
        organization_id text not null, creator_id text, kind text not null, personal_user_id text)`;
      return yield* routeMirrorHints(sql, credential, routeId);
    }).pipe(Effect.provide(pgliteLayer())) as Effect.Effect<unknown, unknown>,
  );
  assert.equal(found, undefined);
  const { mirror } = homeAccountKeyMirror({
    origin: "https://pool.example.invalid",
    signingKey: Redacted.make(key),
    credential: { type: "typesafe" },
    fields: { token: "token" },
  });
  const options = withRouteMirrorHints(
    {
      registrations: [
        {
          provider: "provider",
          method: "token",
          current: true,
          driver: {
            id: "basalt-home",
            revision: "key-mirror-v1",
            start: () => Effect.die("unused"),
            status: () => Effect.die("unused"),
            cancel: () => Effect.void,
            remove: () => Effect.void,
            mirror: (context: never) => Effect.promise(() => mirror(context)),
          },
          fetch: globalThis.fetch,
        },
      ],
    } as never,
    { mirror: () => Effect.succeed(undefined), start: () => Effect.succeed(undefined) },
    routeMirrorHintsKey,
  );
  const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const { envelope } = JSON.parse(String(init?.body)) as { envelope: string };
    sent.push((await openEnvelope(key, "sbam1", envelope)) as Record<string, unknown>);
    return new Response(null, { status: 204 });
  }) as typeof globalThis.fetch;
  await Effect.runPromise(
    options.registrations[0]!.driver.mirror!({
      binding: { account: credential },
      reference: Redacted.make("ref-1"),
      fields: Redacted.make({ token: "secret-value" }),
      deadline: Date.now() + 10_000,
      signal: new AbortController().signal,
      fetch,
    } as never) as Effect.Effect<void, unknown>,
  );
  assert.equal(sent.length, 1);
  assert.equal("hasRules" in sent[0]!, false);
  assert.equal("route" in sent[0]!, false);
});

test("any other database error still fails the mirror, never sends it without hints", async () => {
  const failed = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // The route tables exist but the contributor's table does not: a real storage failure.
      yield* migrateRoutePoliciesWithoutOrganization(sql);
      return yield* Effect.flip(routeMirrorHints(sql, credential, routeId));
    }).pipe(Effect.provide(pgliteLayer())) as Effect.Effect<{ _tag: string }, unknown>,
  );
  assert.equal(failed._tag, "StorageError");
});

/** The route tables alone, without the foreign keys' parent tables the migration expects. */
const migrateRoutePoliciesWithoutOrganization = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`create table organization (id text primary key, metadata text)`;
    yield* sql`create table "user" (id text primary key, name text)`;
    yield* migrateRoutePolicies;
  });
