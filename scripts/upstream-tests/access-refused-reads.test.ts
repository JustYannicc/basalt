import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import * as sdk from "../../.upstream/packages/sdk/src/core.ts";
import { snapshot } from "../../.upstream/packages/sdk/src/implementation/tools.ts";
import { selectedAccountRead } from "../../.upstream/packages/sdk/src/implementation/selected-account-read.ts";
import { makeAppCalls } from "../../.upstream/packages/sdk/src/implementation/app-calls.ts";
import { makeAppCallProtection } from "../../.upstream/packages/sdk/src/implementation/app-call-protection.ts";
import { AppCallProtection } from "../../.upstream/packages/sdk/src/implementation/app-call-context.ts";
import { SelectedAccountReadParents } from "../../.upstream/packages/sdk/src/implementation/selected-account-read.ts";
import { failureDetail } from "../../.upstream/packages/apps/src/implementation/failure-detail.ts";
import { SelectedAccountReadFailed } from "../../.upstream/packages/apps/src/contracts/host.ts";
import {
  account,
  dependency,
  failureOf,
  type HookFailure,
  owner,
  source,
  target,
  withStorage,
} from "./access-refused-fixture.ts";

// The host tells "we failed" from "you may not" on the selected-account read and on app calls.
// These drive the SDK's own read and dispatch over real storage; only the host's access hooks,
// the app connection and the target's tool call are stand-ins, so each case names its cause.

// ---- the selected-account read's checks (selected-account-read.ts `check`) ----

const readCommand = {
  operation: "selected-account-read",
  scope: "app",
  requirement: "seats",
  account,
} as const;

type Lifecycle = Parameters<typeof selectedAccountRead>[3];
const linked = Effect.succeed([{ requirement: "seats", account }]);
const allowed = Effect.succeed(new Set([account]));

/** Read the seat through the SDK's own reader, with the host's access hooks as given. */
const read = (
  hooks: {
    appLinks?: Effect.Effect<
      readonly { requirement: string; account: sdk.AccountId }[],
      HookFailure
    >;
    appResolving?: Effect.Effect<ReadonlySet<sdk.AccountId>, HookFailure>;
  },
  options: { removeApp?: boolean } = {},
) =>
  withStorage((db) =>
    Effect.gen(function* () {
      const state = yield* snapshot(db, {
        app: source,
        accounts: { app: { seats: [account] } },
      });
      const lifecycle = {
        appLinks: () => hooks.appLinks ?? linked,
        userLinks: () => Effect.succeed([]),
        appResolving: () => hooks.appResolving ?? allowed,
      } as unknown as Lifecycle;
      if (options.removeApp === true)
        yield* SqlClient.SqlClient.pipe(
          Effect.flatMap((sql) => sql`delete from executor_apps where id = ${source}`),
          Effect.orDie,
        );
      return yield* Effect.exit(
        selectedAccountRead(db, state, {} as never, lifecycle)(readCommand),
      );
    }),
  ).then(failureOf);

test("selected-account-read check: the fixture's plain read passes every check", async () => {
  assert.equal(await read({}), "succeeded");
});

test("selected-account-read check: the host's refusal of the app recheck is stale, not failed", async () => {
  assert.equal(
    await read({ appResolving: Effect.fail(new sdk.AccessRefused()) }),
    "SelectedAccountReadFailed:stale",
  );
});

test("selected-account-read check: an account the recheck leaves out is stale", async () => {
  assert.equal(
    await read({ appResolving: Effect.succeed(new Set()) }),
    "SelectedAccountReadFailed:stale",
  );
});

test("selected-account-read check: a removed link is stale", async () => {
  assert.equal(await read({ appLinks: Effect.succeed([]) }), "SelectedAccountReadFailed:stale");
});

test("selected-account-read check: a storage fault in the app recheck is failed, never stale", async () => {
  assert.equal(
    await read({ appResolving: Effect.fail(new sdk.StorageError()) }),
    "SelectedAccountReadFailed:failed",
  );
});

test("selected-account-read check: a storage fault reading the links is failed", async () => {
  assert.equal(
    await read({ appLinks: Effect.fail(new sdk.StorageError()) }),
    "SelectedAccountReadFailed:failed",
  );
});

test("selected-account-read check: an app removed during the read is stale, not failed", async () => {
  assert.equal(await read({}, { removeApp: true }), "SelectedAccountReadFailed:stale");
});

test("selected-account-read check: a parent call's recheck that no longer holds is stale", async () => {
  const parent = {
    source: { app: source, version: "dpl_source", build: `bld_${source}` },
    target: {
      app: target,
      version: "dpl_target",
      build: `bld_${target}`,
      tool: "accountView",
      kind: "query",
      accounts: { app: {} },
      accountVersions: [],
    },
    connection: { id: "con_gone", dependency: "accountView", scope: "app", revision: 1 },
    declaration: dependency,
  };
  // The parent's connection is gone, so its own recheck refuses with AppCallFailed `stale`.
  assert.equal(
    await withStorage((db) =>
      Effect.gen(function* () {
        const state = yield* snapshot(db, {
          app: source,
          accounts: { app: { seats: [account] } },
        });
        const lifecycle = {
          appLinks: () => linked,
          userLinks: () => Effect.succeed([]),
          appResolving: () => allowed,
        } as unknown as Lifecycle;
        return yield* Effect.exit(
          selectedAccountRead(
            db,
            state,
            { find: () => Effect.succeed(null) } as never,
            lifecycle,
          )(readCommand).pipe(Effect.provideService(SelectedAccountReadParents, [parent] as never)),
        );
      }),
    ).then(failureOf),
    "SelectedAccountReadFailed:stale",
  );
});

// ---- app calls (app-calls.ts `dispatchAppCall`) ----

const connectionRow = {
  id: "con_view",
  owner,
  dependency: "accountView",
  subject: "",
  target,
  revision: 1,
  enabled: true,
  authorizer: "local",
};
const connections = {
  find: () => Effect.succeed(connectionRow),
  payload: () => Effect.succeed({ accounts: { app: {} }, selections: [], declaration: dependency }),
  view: (row: typeof connectionRow) => ({
    id: row.id,
    dependency: row.dependency,
    target: row.target,
    scope: "app",
    revision: row.revision,
    enabled: true,
  }),
};
/** A target tool failure as the target's host reports it, from the app's own thrown error. */
const thrown = (error: unknown) =>
  new sdk.ToolCallFailed({
    app: target,
    version: sdk.VersionId.make("dpl_target"),
    tool: sdk.ToolName.make("accountView"),
    reason: "The tool failed",
    failure: failureDetail(error, []) as never,
  });

/**
 * Dispatch one call from the source app. `appCallAs` stands in for the host's access hook: it is
 * asked first for the target's account versions, then around the call itself.
 */
const dispatch = (input: {
  kind?: "query" | "mutation";
  effects?: boolean;
  call?: Effect.Effect<unknown, HookFailure | sdk.ToolCallFailed>;
  appCallAs?: <A, E>(step: number, work: Effect.Effect<A, E>) => Effect.Effect<A, E | HookFailure>;
  break?: boolean;
}) =>
  withStorage((db) =>
    Effect.gen(function* () {
      let step = 0;
      const calls = makeAppCalls({
        db,
        crypto: {} as never,
        receipts: {} as never,
        supportsEffects: () => Effect.succeed(input.effects ?? false),
        connections: connections as never,
        tools: () =>
          ({
            call: () => input.call ?? Effect.succeed({ status: "completed", value: { ok: true } }),
          }) as never,
        ...(input.appCallAs === undefined
          ? {}
          : {
              hooks: {
                appCallAs: <A, E>(_call: unknown, work: Effect.Effect<A, E>) =>
                  input.appCallAs!(step++, work),
              } as never,
            }),
      });
      if (input.break === true)
        yield* SqlClient.SqlClient.pipe(
          Effect.flatMap((sql) => sql`drop table executor_apps cascade`),
          Effect.orDie,
        );
      const kind = input.kind ?? "query";
      return yield* Effect.exit(
        calls.dispatchAppCall(
          {
            app: source,
            build: `bld_${source}`,
            ...(kind === "mutation" ? { effect: { invocation: "inv_1", call: 0 } } : {}),
          },
          {
            operation: "app-call",
            connection: "accountView",
            target,
            tool: kind === "query" ? "accountView" : "record",
            kind,
            input: {},
          },
        ),
      );
    }),
  ).then(failureOf);

test("app-calls dispatchAppCall: the fixture's plain query completes", async () => {
  assert.equal(await dispatch({}), "succeeded");
});

test("app-calls dispatchAppCall: the host refusing the account versions read is denied", async () => {
  assert.equal(
    await dispatch({
      appCallAs: (step, work) => (step === 0 ? Effect.fail(new sdk.AccessRefused()) : work),
    }),
    "AppCallFailed:denied",
  );
});

test("app-calls dispatchAppCall: the host refusing the call itself is denied", async () => {
  assert.equal(
    await dispatch({
      appCallAs: (step, work) => (step === 1 ? Effect.fail(new sdk.AccessRefused()) : work),
    }),
    "AppCallFailed:denied",
  );
});

test("app-calls dispatchAppCall: a storage fault in the host's access hook makes a query's outcome unknown", async () => {
  assert.equal(
    await dispatch({
      appCallAs: (step, work) => (step === 1 ? Effect.fail(new sdk.StorageError()) : work),
    }),
    "AppCallFailed:outcome_unknown",
  );
});

test("app-calls dispatchAppCall: a storage fault in its own reads makes a query's outcome unknown", async () => {
  assert.equal(await dispatch({ break: true }), "AppCallFailed:outcome_unknown");
});

test("app-calls dispatchAppCall: the target's storage fault makes a query's outcome unknown", async () => {
  assert.equal(
    await dispatch({ call: Effect.fail(new sdk.StorageError()) }),
    "AppCallFailed:outcome_unknown",
  );
});

test("app-calls dispatchAppCall: the target's failed account read makes a query's outcome unknown", async () => {
  const failed = thrown(new SelectedAccountReadFailed({ reason: "failed", retryable: false }));
  assert.equal(await dispatch({ call: Effect.fail(failed) }), "AppCallFailed:outcome_unknown");
});

test("app-calls dispatchAppCall: every refusal of the target's account read stays denied", async () => {
  for (const reason of ["stale", "unavailable", "invalid_input"] as const) {
    const refused = thrown(new SelectedAccountReadFailed({ reason, retryable: false }));
    assert.equal(await dispatch({ call: Effect.fail(refused) }), "AppCallFailed:denied", reason);
  }
});

test("app-calls dispatchAppCall: the target refusing its own access is denied, not unknown", async () => {
  assert.equal(
    await dispatch({ call: Effect.fail(new sdk.AccessRefused()) }),
    "AppCallFailed:denied",
  );
});

test("app-calls dispatchAppCall: an app's own error named like a read failure, from the app itself, stays denied", async () => {
  // Only a failure the target's code threw with the read's own reason counts; a look-alike
  // without the `failed` reason does not.
  const lookalike = thrown(Object.assign(new Error("no"), { name: "SelectedAccountReadFailed" }));
  assert.equal(await dispatch({ call: Effect.fail(lookalike) }), "AppCallFailed:denied");
});

test("app-calls dispatchAppCall: a mutation never reads outcome unknown from a storage fault here", async () => {
  // A mutation keeps its own outcomes: these storage faults come before anything is written.
  assert.equal(await dispatch({ kind: "mutation", break: true }), "AppCallFailed:denied");
  assert.equal(
    await dispatch({
      kind: "mutation",
      effects: true,
      appCallAs: (step, work) => (step === 0 ? Effect.fail(new sdk.StorageError()) : work),
    }),
    "AppCallFailed:denied",
  );
});

// ---- the target's admission of an app call (app-call-protection.ts) ----

/** The target host's admission of the source app's query, with the host's access hook failing. */
const admit = (error: HookFailure) =>
  withStorage((db) =>
    Effect.gen(function* () {
      const protection = makeAppCallProtection({
        db,
        crypto: {} as never,
        connections: {
          find: () => Effect.succeed(connectionRow),
          payload: () =>
            Effect.succeed({ accounts: { app: {} }, selections: [], declaration: dependency }),
        } as never,
        hooks: { appCallAs: () => Effect.fail(error) } as never,
      } as never);
      const policy = protection({ app: target, build: `bld_${target}` });
      return yield* Effect.exit(
        policy({
          decision: "approved",
          tool: "accountView",
          kind: "query",
          input: {},
        } as never).pipe(
          Effect.provideService(AppCallProtection, {
            source: { app: source, version: "dpl_source", build: `bld_${source}` },
            target: {
              app: target,
              version: "dpl_target",
              build: `bld_${target}`,
              tool: "accountView",
              kind: "query",
              accounts: { app: {} },
              accountVersions: [],
            },
            connection: { id: "con_view", dependency: "accountView", scope: "app", revision: 1 },
            declaration: dependency,
          } as never),
        ),
      );
    }),
  ).then(failureOf);

test("app-call-protection: the host refusing the protected call is denied", async () => {
  assert.equal(await admit(new sdk.AccessRefused()), "AppCallFailed:denied");
});

test("app-call-protection: a storage fault in the host's access hook still reads denied (left as is)", async () => {
  // Named in the change: the target's own admission collapses every failure to one decision, and
  // telling them apart needs a reply change. Pinned so changing it is a deliberate choice.
  assert.equal(await admit(new sdk.StorageError()), "AppCallFailed:denied");
});
