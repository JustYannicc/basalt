import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Crypto, Effect, Option, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { pgliteLayer } from "../../.upstream/packages/fumadb-effect/src/pglite.ts";
import { OwnerId, type AccountId, type AppId } from "../../.upstream/packages/sdk/src/core.ts";
import {
  routeStartHints,
  withRouteMirrorHints,
} from "../../.upstream/apps/hosted/server/src/implementation/route-mirror-hints.ts";
import { routePolicyCommands } from "../../.upstream/apps/hosted/server/src/implementation/route-policy-commands.ts";
import { migrateRoutePolicies } from "../../.upstream/apps/hosted/server/src/implementation/route-policy-store.ts";
import { routeMirrorHintsKey } from "../../.upstream/apps/hosted/server/src/implementation/account-key-mirror.ts";
import {
  poolAccountAcquisition,
  routeSignInMessage,
  routeSignInUnsupportedMessage,
} from "../../.upstream/apps/hosted/server/src/implementation/pool-account-acquisition.ts";
import { openEnvelope } from "../../src/pool/token.ts";
import { failing } from "./route-driver-view.ts";

const acc = (id: string) => id as AccountId;
const appId = (id: string) => id as AppId;
const person = { organization: "org-a", user: "user-a" };
const device = { account: acc("acc_device1") };
const routed = { routeId: "rt_aaaaaaaaaaaaaaaaaaaaaaaaaa", owner: "org/org-a/user/user-a" };
const allow = { route: () => Effect.void, target: () => Effect.void };
const gateway = { select: <A>(settings: A) => Effect.succeed(settings) };
const routeId = (_organization: string, account: string) =>
  Effect.succeed(account === device.account ? routed.routeId : null);

/** An organization with two pools; rules belong to the person signing in unless said otherwise. */
const run = <A, E>(body: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, never>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`create table organization (id text primary key, metadata text)`;
      yield* sql`create table "user" (id text primary key, name text)`;
      yield* sql`create table executor_accounts (id text primary key)`;
      yield* sql`create table hosted_account_access (account_id text primary key,
        organization_id text not null, creator_id text, kind text not null, personal_user_id text)`;
      yield* sql`insert into hosted_account_access values ('acc_shared', 'org-a', 'user-a', 'shared', null)`;
      yield* sql`insert into organization values ('org-a', ${JSON.stringify({
        basaltPools: { main: { app: "app_pool" }, other: { app: "app_other" } },
      })})`;
      yield* sql`insert into executor_accounts values ('acc_device1')`;
      yield* migrateRoutePolicies;
      return yield* body(sql);
    }).pipe(Effect.provide(pgliteLayer())),
  );
const rules = (sql: SqlClient.SqlClient, who = person) =>
  routePolicyCommands(sql, who, allow, gateway);
const start = (sql: SqlClient.SqlClient, fields: { actor?: string; pool?: string } = {}) =>
  routeStartHints(
    sql,
    {
      organization: "org-a",
      actor: "actor" in fields ? fields.actor : person.user,
      pool: "pool" in fields ? fields.pool : "app_pool",
    },
    routeId,
  );

test("a sign-in by someone without rules carries no route, as on main", () =>
  run((sql) => Effect.map(start(sql), (found) => assert.deepEqual(found, { hasRules: false }))));

test("an owner whose only routing rule is for the pool app gets a decisive route", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* rules(sql).save({
        target: { kind: "app", app: appId("app_pool") },
        route: device,
        origin: "person",
      });
      assert.deepEqual(yield* start(sql), { hasRules: true, route: routed });
    }),
  ));

test("a rule for another pool does not touch this sign-in", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* rules(sql).save({
        target: { kind: "app", app: appId("app_other") },
        route: device,
        origin: "person",
      });
      assert.deepEqual(yield* start(sql), { hasRules: false });
    }),
  ));

test("the pool app's direct rule beats everything through a route for this sign-in", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* rules(sql).switchOn({ ...device, exitId: "exit-1", whenDown: "stop" });
      yield* rules(sql).save({
        target: { kind: "app", app: appId("app_pool") },
        route: "direct",
        origin: "person",
      });
      assert.deepEqual(yield* start(sql), { hasRules: true, route: null });
    }),
  ));

test("a teammate's sign-in in the same organization never takes this person's route", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* rules(sql).switchOn({ ...device, exitId: "exit-1", whenDown: "stop" });
      assert.deepEqual(yield* start(sql), { hasRules: true, route: routed });
      assert.deepEqual(yield* start(sql, { actor: "user-b" }), { hasRules: false });
    }),
  ));

test("a reconnect is decided under the credential's contributor, not whoever reconnects", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* rules(sql).switchOn({ ...device, exitId: "exit-1", whenDown: "stop" });
      const reconnect = (actor: string) =>
        routeStartHints(
          sql,
          { organization: "org-a", actor, pool: "app_pool", account: "acc_shared" },
          routeId,
        );
      assert.deepEqual(yield* reconnect("user-b"), { hasRules: true, route: routed });
      yield* rules(sql).switchOff(device);
      yield* rules(sql, { organization: "org-a", user: "user-b" }).switchOn({
        ...device,
        exitId: "exit-1",
        whenDown: "stop",
      });
      assert.deepEqual(yield* reconnect("user-b"), { hasRules: false });
    }),
  ));

test("a sign-in without a person or a pool sends what main sends, or waits for the pool", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* rules(sql).save({
        target: { kind: "app", app: appId("app_pool") },
        route: device,
        origin: "person",
      });
      assert.equal(yield* start(sql, { actor: undefined }), undefined);
      assert.deepEqual(yield* start(sql, { pool: undefined }), { hasRules: true });
    }),
  ));

const signingKey = "ab".repeat(32);
const crypto = Crypto.make({
  randomBytes: (size) => new Uint8Array(size),
  digest: (_algorithm, data) =>
    Effect.succeed(new Uint8Array(createHash("sha256").update(data).digest())),
});
const claude = async (answer: (claims: Record<string, unknown>) => Response) => {
  const options = await Effect.runPromise(
    poolAccountAcquisition(Option.some(Redacted.make(signingKey)), "https://pool.example").pipe(
      Effect.provideService(Crypto.Crypto, crypto),
    ),
  );
  const seen: Record<string, unknown>[] = [];
  const registration = options.registrations.find((entry) => entry.method === "claude")!;
  const context = {
    owner: OwnerId.make("organization:org-a"),
    provider: registration.provider,
    method: "claude",
    operation: "fixture-start",
    deadline: Date.now() + 30_000,
    signal: new AbortController().signal,
    actor: person.user,
    target: { app: "app_pool", requirement: "claude" },
    fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
      const { envelope } = JSON.parse(String(init?.body)) as { envelope: string };
      const claims = (await openEnvelope(signingKey, "sbaa1", envelope)) as Record<string, unknown>;
      seen.push(claims);
      return answer(claims);
    }) as typeof globalThis.fetch,
  };
  return {
    options,
    registration: { ...registration, driver: failing(registration.driver) },
    context,
    seen,
  };
};
const opened = () =>
  Response.json({ session: "home-session", url: "https://provider.invalid/authorize" });

test("the Home sign-in start carries the hints, and only when the host supplied them", async () => {
  const { options, context, seen } = await claude(opened);
  const hinted = withRouteMirrorHints(
    options,
    {
      mirror: () => Effect.undefined,
      start: (started) =>
        Effect.succeed(
          started.actor === person.user ? { hasRules: true, route: routed } : undefined,
        ),
    },
    routeMirrorHintsKey,
  );
  const plain = options.registrations.find((entry) => entry.method === "claude")!;
  const wrapped = hinted.registrations.find((entry) => entry.method === "claude")!;
  await Effect.runPromise(failing(plain.driver).start({ ...context }));
  await Effect.runPromise(failing(wrapped.driver).start({ ...context }));
  await Effect.runPromise(failing(wrapped.driver).start({ ...context, actor: "user-b" }));
  assert.equal("hasRules" in seen[0]!, false);
  assert.deepEqual([seen[1]!.hasRules, seen[1]!.route], [true, routed]);
  assert.equal("hasRules" in seen[2]!, false);
});

test("an imported login file carries the hints too", async () => {
  const seen: unknown[] = [];
  const options = withRouteMirrorHints(
    {
      registrations: [
        {
          provider: "provider",
          method: "claude",
          current: true,
          driver: {
            id: "basalt-home",
            revision: "oauth-v1",
            start: () => Effect.die("unused"),
            status: () => Effect.die("unused"),
            cancel: () => Effect.void,
            remove: () => Effect.void,
            importCredentials: (context: Record<symbol, unknown>) =>
              Effect.sync(() => void seen.push(context[routeMirrorHintsKey])),
          },
          fetch: globalThis.fetch,
        },
      ],
    } as never,
    {
      mirror: () => Effect.succeed({ hasRules: true, route: routed }),
      start: () => Effect.undefined,
    },
    routeMirrorHintsKey,
  );
  await Effect.runPromise(
    failing(options.registrations[0]!.driver).importCredentials!({
      binding: { account: "acc_imported" },
    } as never),
  );
  assert.deepEqual(seen, [{ hasRules: true, route: routed }]);
});

test("a pool refusing a routed sign-in ends it with the route message and sends nothing more", async () => {
  const { registration, context, seen } = await claude(() =>
    Response.json({ error: "route_unavailable" }, { status: 409 }),
  );
  const started = await Effect.runPromise(registration.driver.start(context));
  assert.equal(started.message, routeSignInMessage);
  assert.equal(
    routeSignInMessage,
    "Your route isn't available, so this sign-in didn't start and nothing was sent. Check the route in the Tailscale app, then try again.",
  );
  const status = await Effect.runPromise(
    registration.driver.status(context, { session: started.session }),
  );
  assert.deepEqual(status, { state: "failed", message: routeSignInMessage });
  await Effect.runPromise(registration.driver.cancel(context, { session: started.session }));
  const submitted = await Effect.runPromise(
    registration.driver.submit!(context, { session: started.session, value: "code" }),
  );
  assert.deepEqual(submitted, { state: "failed", message: routeSignInMessage });
  assert.equal(seen.length, 1);
});

test("a pool refusing a sign-in its route cannot carry ends it with the unsupported message", async () => {
  const { registration, context, seen } = await claude(() =>
    Response.json({ error: "route_unsupported" }, { status: 409 }),
  );
  const started = await Effect.runPromise(registration.driver.start(context));
  assert.equal(started.message, routeSignInUnsupportedMessage);
  assert.equal(
    routeSignInUnsupportedMessage,
    "This kind of subscription can't sign in through your route yet, so this sign-in didn't start and nothing was sent. If you sign it in with this app set to direct in the Tailscale app, that sign-in leaves from Signalbox's own address, not your exit node.",
  );
  const status = await Effect.runPromise(
    registration.driver.status(context, { session: started.session }),
  );
  assert.deepEqual(status, { state: "failed", message: routeSignInUnsupportedMessage });
  assert.equal(seen.length, 1);
});

test("a routed sign-in that fails later with the pool's route failure shows the route message", async () => {
  const { registration, context } = await claude((claims) =>
    claims.action === "start"
      ? opened()
      : Response.json({ state: "failed", message: "route_unavailable" }),
  );
  const started = await Effect.runPromise(registration.driver.start(context));
  const status = await Effect.runPromise(
    registration.driver.status(context, { session: started.session }),
  );
  assert.deepEqual(status, { state: "failed", message: routeSignInMessage });
});

test("any other failed status keeps its own message", async () => {
  const { registration, context } = await claude((claims) =>
    claims.action === "start"
      ? opened()
      : Response.json({ state: "failed", message: "The provider declined the sign-in." }),
  );
  const started = await Effect.runPromise(registration.driver.start(context));
  const status = await Effect.runPromise(
    registration.driver.status(context, { session: started.session }),
  );
  assert.deepEqual(status, { state: "failed", message: "The provider declined the sign-in." });
});

test("no other refusal turns into the route message", async () => {
  for (const response of [
    () => Response.json({ error: "something_else" }, { status: 409 }),
    () => Response.json({ error: "route_unavailable" }, { status: 503 }),
    () => new Response("not json", { status: 409 }),
  ]) {
    const { registration, context } = await claude(response);
    const outcome = await Effect.runPromise(
      registration.driver
        .start(context)
        .pipe(Effect.match({ onFailure: (error) => error, onSuccess: (value) => value })),
    );
    assert.notEqual((outcome as { message?: string }).message, routeSignInMessage);
    assert.notEqual((outcome as { message?: string }).message, routeSignInUnsupportedMessage);
    assert.equal((outcome as { _tag?: string })._tag, "InteractiveConnectionFailed");
  }
});
