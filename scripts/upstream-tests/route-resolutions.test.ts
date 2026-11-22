import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { StorageError } from "../../.upstream/packages/sdk/src/core.ts";
import { pgliteLayer } from "../../.upstream/packages/fumadb-effect/src/pglite.ts";
import type { AccountId, AppId } from "../../.upstream/packages/sdk/src/core.ts";

const acc = (id: string) => id as AccountId;
const appId = (id: string) => id as AppId;
import { signEnvelope } from "../../.upstream/apps/hosted/server/src/implementation/pool-token.ts";
import {
  answerRouteResolutions,
  routeResolutionResponse,
  type RouteResolutionPorts,
  resolvePoolRoutes,
  routeResolutionPath,
  routeResolutionPrefix,
} from "../../.upstream/apps/hosted/server/src/implementation/route-resolutions.ts";
import { routePolicyCommands } from "../../.upstream/apps/hosted/server/src/implementation/route-policy-commands.ts";
import {
  migrateRoutePolicies,
  routePolicyRevision,
} from "../../.upstream/apps/hosted/server/src/implementation/route-policy-store.ts";

// P3's golden fixture, copied unchanged: the pool signs these exact requests.
const fixture = JSON.parse(
  readFileSync(new URL("./route-resolution.fixture.json", import.meta.url), "utf8"),
);
const [a1, a2, a3] = fixture.resolve.payload.references as string[];
const now = fixture.resolve.payload.at + 1_000;
const user = { organization: "example-org", user: "example-user" };
const teammate = { organization: "example-org", user: "example-teammate" };
const route = { account: acc("acc_route1") };
const allow = { route: () => Effect.void, target: () => Effect.void };
const gateway = { select: <A>(settings: A) => Effect.succeed(settings) };

/** The pool's membership and the route registration, as the host's ports would answer them. */
const ports = {
  accounts: (organization: string, pool: string) =>
    Effect.succeed(
      organization === fixture.scope.organization && pool === fixture.scope.pool
        ? new Map([
            [a1!, acc("acc_credusr")],
            [a2!, acc("acc_credmate")],
          ])
        : new Map<string, string>(),
    ),
  routeId: (_organization: string, account: string) =>
    Effect.succeed(account === route.account ? "rt_aaaaaaaaaaaaaaaaaaaaaaaaaa" : null),
};

/** Seven rule changes, so the revision is the fixture's: the user's route ends switched on. */
const seeded = <A>(body: (sql: SqlClient.SqlClient) => Effect.Effect<A, unknown, never>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`create table organization (id text primary key)`;
      yield* sql`create table "user" (id text primary key, name text)`;
      yield* sql`create table hosted_account_access (account_id text primary key,
        organization_id text not null, creator_id text, kind text not null, personal_user_id text)`;
      yield* sql`insert into organization values ('example-org')`;
      yield* sql`insert into hosted_account_access values
        ('acc_credusr', 'example-org', 'example-user', 'personal', 'example-user'),
        ('acc_credmate', 'example-org', 'example-teammate', 'personal', 'example-teammate')`;
      yield* sql`create table executor_accounts (id text primary key)`;
      yield* sql`insert into executor_accounts values ('acc_route1')`;
      yield* migrateRoutePolicies;
      const mine = routePolicyCommands(sql, user, allow, gateway);
      const theirs = routePolicyCommands(sql, teammate, allow, gateway);
      yield* mine.switchOn({ ...route, exitId: "exit-1", whenDown: "stop" });
      yield* mine.switchOff(route);
      yield* mine.switchOn({ ...route, exitId: "exit-1", whenDown: "stop" });
      const other = yield* theirs.save({ target: { kind: "everything" }, route, origin: "person" });
      yield* theirs.revoke(other.id, other.revision);
      const app = yield* mine.save({
        target: { kind: "app", app: appId("app_mail") },
        route: "direct",
        origin: "person",
      });
      yield* mine.revoke(app.id, app.revision);
      assert.equal(yield* routePolicyRevision(sql), fixture.resolve.response.body.revision);
      return yield* body(sql);
    }).pipe(Effect.provide(pgliteLayer())) as Effect.Effect<A, unknown>,
  );

const answer = (
  sql: SqlClient.SqlClient,
  envelope: unknown,
  overrides: { now?: number; previousKey?: string } = {},
) =>
  answerRouteResolutions({
    envelope,
    now: overrides.now ?? now,
    key: fixture.signingKey,
    previousKey: overrides.previousKey,
    resolve: (request) => resolvePoolRoutes(sql, ports, request),
  });

test("the endpoint is P3's path and prefix", () => {
  assert.equal(routeResolutionPath, fixture.path);
  assert.equal(routeResolutionPrefix, fixture.prefix);
});

test("the signed resolve request gets the fixture's response byte for byte", () =>
  seeded((sql) =>
    Effect.gen(function* () {
      const reply = yield* answer(sql, fixture.resolve.request.envelope);
      assert.equal(reply.status, fixture.resolve.response.status);
      assert.equal(
        JSON.stringify(reply.status === 200 ? reply.body : null),
        JSON.stringify(fixture.resolve.response.body),
      );
      assert.deepEqual(Object.keys(reply.status === 200 ? reply.body.resolutions : {}), [
        a1,
        a2,
        a3,
      ]);
    }),
  ));

test("the empty poll answers only the revision", () =>
  seeded((sql) =>
    Effect.gen(function* () {
      const reply = yield* answer(sql, fixture.poll.request.envelope);
      assert.equal(reply.status, fixture.poll.response.status);
      assert.equal(
        JSON.stringify(reply.status === 200 ? reply.body : null),
        JSON.stringify(fixture.poll.response.body),
      );
    }),
  ));

test("an unknown pool is a 200 with nulls, never a 404", () =>
  seeded((sql) =>
    Effect.gen(function* () {
      const envelope = yield* Effect.promise(() =>
        signEnvelope(fixture.signingKey, fixture.prefix, {
          ...fixture.resolve.payload,
          pool: "another-pool",
        }),
      );
      const reply = yield* answer(sql, envelope);
      assert.equal(reply.status, 200);
      assert.deepEqual(
        reply.status === 200 ? reply.body.resolutions : null,
        Object.fromEntries(
          [a1, a2, a3].map((reference) => [reference, { routeId: null, owner: null }]),
        ),
      );
    }),
  ));

test("refusals: bad signature or window 401, malformed or oversized 400; the previous key still opens", () =>
  seeded((sql) =>
    Effect.gen(function* () {
      const sign = (payload: object, key = fixture.signingKey) =>
        Effect.promise(() => signEnvelope(key, fixture.prefix, payload));
      const status = (envelope: unknown, overrides?: { now?: number; previousKey?: string }) =>
        answer(sql, envelope, overrides).pipe(Effect.map((reply) => reply.status));
      const tampered = `${fixture.resolve.request.envelope.slice(0, -2)}xx`;
      assert.equal(yield* status(tampered), fixture.refusals.expiredOrBadSignature);
      assert.equal(
        yield* status(fixture.resolve.request.envelope, { now: fixture.resolve.payload.expiresAt }),
        fixture.refusals.expiredOrBadSignature,
      );
      assert.equal(
        yield* status(fixture.resolve.request.envelope, { now: fixture.resolve.payload.at - 1 }),
        fixture.refusals.expiredOrBadSignature,
      );
      const long = yield* sign({
        ...fixture.resolve.payload,
        expiresAt: fixture.resolve.payload.at + fixture.refusals.maxLifetimeMs + 1,
      });
      assert.equal(yield* status(long), fixture.refusals.expiredOrBadSignature);
      const many = yield* sign({
        ...fixture.resolve.payload,
        references: Array.from(
          { length: fixture.refusals.maxReferences + 1 },
          (_, i) => `ref-${i}`,
        ),
      });
      assert.equal(yield* status(many), fixture.refusals.tooManyReferences);
      const most = yield* sign({
        ...fixture.resolve.payload,
        references: Array.from({ length: fixture.refusals.maxReferences }, (_, i) => `ref-${i}`),
      });
      assert.equal(yield* status(most), 200);
      assert.equal(
        yield* status(yield* sign({ ...fixture.resolve.payload, action: "other" })),
        400,
      );
      assert.equal(yield* status(42), 400);
      const rotated = "6b".repeat(32);
      const old = yield* sign(fixture.resolve.payload, rotated);
      assert.equal(yield* status(old), 401);
      assert.equal(yield* status(old, { previousKey: rotated }), 200);
    }),
  ));

test("a route lookup that fails answers an error, never a routed credential sent direct", () =>
  seeded((sql) =>
    Effect.gen(function* () {
      const failing = yield* Effect.flip(
        resolvePoolRoutes(
          sql,
          { ...ports, routeId: () => Effect.fail(new StorageError()) },
          fixture.resolve.payload,
        ),
      );
      assert.equal(failing._tag, "StorageError");
      const answered = yield* Effect.flip(
        answerRouteResolutions({
          envelope: fixture.resolve.request.envelope,
          now,
          key: fixture.signingKey,
          resolve: (request) =>
            resolvePoolRoutes(
              sql,
              { ...ports, routeId: () => Effect.fail(new StorageError()) },
              request,
            ),
        }),
      );
      assert.equal(answered._tag, "StorageError");
    }),
  ));

test("at the HTTP boundary a failing lookup is 503, never 404 and never 200", () =>
  seeded((sql) =>
    Effect.gen(function* () {
      const failing: RouteResolutionPorts = {
        ...ports,
        routeId: () => Effect.fail(new StorageError()),
      };
      const response = (resolvePorts: RouteResolutionPorts) =>
        routeResolutionResponse(
          answerRouteResolutions({
            envelope: fixture.resolve.request.envelope,
            now,
            key: fixture.signingKey,
            resolve: (request) => resolvePoolRoutes(sql, resolvePorts, request),
          }),
        );
      assert.equal((yield* response(failing)).status, 503);
      assert.equal((yield* response(ports)).status, 200);
      const membership: RouteResolutionPorts = {
        ...ports,
        accounts: () => Effect.fail(new StorageError()),
      };
      assert.equal((yield* response(membership)).status, 503);
      const unsigned = yield* routeResolutionResponse(
        answerRouteResolutions({
          envelope: `${fixture.resolve.request.envelope}x`,
          now,
          key: fixture.signingKey,
          resolve: (request) => resolvePoolRoutes(sql, ports, request),
        }),
      );
      assert.equal(unsigned.status, 401);
    }),
  ));
