import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import type { SqlClient, SqlError } from "effect/sql";
import { failureOf, type HookFailure } from "./access-refused-fixture.ts";
import { fixture, organization } from "./pool-access-fixture.ts";
import { AppId, OwnerId } from "../../.upstream/packages/sdk/src/core.ts";
import { hostedResourceLifecycle } from "../../.upstream/apps/hosted/server/src/implementation/resource-lifecycle.ts";
import { AccessLifecycle } from "../../.upstream/apps/hosted/server/src/contracts/access-lifecycle.ts";
import { CurrentUserId } from "../../.upstream/apps/hosted/server/src/contracts/auth.ts";
import { organizationOwner } from "../../.upstream/apps/hosted/server/src/contracts/organization.ts";

// The hosted access hooks the selected-account read and app calls consult answer a refusal as
// AccessRefused and only a storage fault as StorageError. Real hooks over real tables; the
// fixture's apps are private to their creator, "owner".

const app = AppId.make("app_ordinary");
const pool = AppId.make("app_pool-fixture");
const owner = organizationOwner(organization);

type Hooks = {
  appResolving: (
    app: unknown,
    accounts: unknown,
    appUses: unknown,
  ) => Effect.Effect<unknown, HookFailure>;
  appCallAs: (input: unknown, work: Effect.Effect<string>) => Effect.Effect<unknown, HookFailure>;
};

/** One hook call as `user`, after `prepare` changes the tables. */
const asUser = (
  user: string,
  call: (hooks: Hooks) => Effect.Effect<unknown, HookFailure>,
  prepare: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError.SqlError> = () =>
    Effect.void,
) => {
  let result = "not run";
  return fixture(({ sql, hook }) =>
    Effect.gen(function* () {
      const lifecycle = yield* hostedResourceLifecycle.pipe(
        Effect.provide(NodeCrypto.layer),
        Effect.provideService(AccessLifecycle, hook),
      );
      yield* prepare(sql);
      result = failureOf(
        yield* Effect.exit(
          call(lifecycle.hooks as unknown as Hooks).pipe(
            Effect.provideService(CurrentUserId, user),
          ),
        ),
      );
    }),
  ).then(() => result);
};

const recheck =
  (target = { id: app, owner }) =>
  (hooks: Hooks) =>
    hooks.appResolving(target, [], []);

test("resource-lifecycle appResolving: the app's creator passes", async () => {
  assert.equal(await asUser("owner", recheck()), "succeeded");
});

test("resource-lifecycle appResolving: a member the app isn't shared with is AccessRefused", async () => {
  assert.equal(await asUser("guest", recheck()), "AccessRefused:");
});

test("resource-lifecycle appResolving: someone outside the organization is AccessRefused", async () => {
  assert.equal(await asUser("stranger", recheck()), "AccessRefused:");
});

test("resource-lifecycle appResolving: an app outside any organization is AccessRefused", async () => {
  const personal = { id: app, owner: OwnerId.make("user:owner") };
  assert.equal(await asUser("owner", recheck(personal)), "AccessRefused:");
});

test("resource-lifecycle appResolving: a storage fault is StorageError, never a refusal", async () => {
  assert.equal(
    await asUser("owner", recheck(), (sql) => sql`drop table hosted_app_access`),
    "StorageError:",
  );
});

/** An app call from the pool to the ordinary app, as the host's `appCallAs` sees it. */
const call =
  (extra: Record<string, unknown> = {}) =>
  (hooks: Hooks) =>
    hooks.appCallAs(
      {
        app: pool,
        owner,
        target: app,
        scope: "app",
        authorizer: "owner",
        ...extra,
      },
      Effect.succeed("ran"),
    );

test("resource-lifecycle appCallAs: the owner's own call runs", async () => {
  assert.equal(await asUser("owner", call()), "succeeded");
});

test("resource-lifecycle appCallAs: an authorizer outside the owner's organization is AccessRefused", async () => {
  // The hook checks the call's caller, or its authorizer when it has none, not the request's user.
  assert.equal(await asUser("owner", call({ authorizer: "stranger" })), "AccessRefused:");
});

test("resource-lifecycle appCallAs: a caller who may not use the calling app is AccessRefused", async () => {
  assert.equal(await asUser("owner", call({ caller: "guest" })), "AccessRefused:");
});

test("resource-lifecycle appCallAs: an authorizer who may not use the target is AccessRefused", async () => {
  assert.equal(await asUser("owner", call({ authorizer: "guest" })), "AccessRefused:");
});

test("resource-lifecycle appCallAs: a storage fault is StorageError, never a refusal", async () => {
  assert.equal(
    await asUser("owner", call(), (sql) => sql`drop table member cascade`),
    "StorageError:",
  );
});

test("account-source-authority: an account-view connection used for another tool is AccessRefused", async () => {
  const outcome = await asUser(
    "owner",
    call({
      call: {
        dependency: "accountView",
        tool: "somethingElse",
        kind: "query",
        input: {},
        accounts: { app: {} },
        selections: [],
      },
    }),
  );
  assert.equal(outcome, "AccessRefused:");
});

/** An account-view call from the pool, with `change` applied to the fields these checks read. */
const accountView = (change: Record<string, unknown>) =>
  call({
    call: {
      dependency: "accountView",
      tool: "accountView",
      kind: "query",
      input: { account: "acc_seat" },
      accounts: { app: { seats: ["acc_seat"] } },
      selections: [],
      ...change,
    },
  });

test("account-source-authority: an account-view connection used to write is AccessRefused", async () => {
  assert.equal(await asUser("owner", accountView({ kind: "mutation" })), "AccessRefused:");
});

test("account-source-authority: an account-view request it can't read is AccessRefused", async () => {
  assert.equal(
    await asUser("owner", accountView({ input: { seat: "acc_seat" } })),
    "AccessRefused:",
  );
});

test("account-source-authority: an account-view request for an account outside the call is AccessRefused", async () => {
  assert.equal(
    await asUser("owner", accountView({ input: { account: "acc_other" } })),
    "AccessRefused:",
  );
});
