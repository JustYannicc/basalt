import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Cause, Crypto, Effect, Exit, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as sdk from "../../.upstream/packages/sdk/src/core.ts";
import { snapshot } from "../../.upstream/packages/sdk/src/implementation/tools.ts";
import {
  makeDeclarationCache,
  makeDeclarations,
} from "../../.upstream/packages/sdk/src/implementation/declarations.ts";
import {
  account,
  failureOf,
  type HookFailure,
  owner,
  source,
  withStorage,
} from "./access-refused-fixture.ts";

// A refused account use reaches a tool's caller as AccessRefused (403), and a storage fault as
// StorageError (500), through the SDK's own call, read-ahead and kept-result checks. The host's
// app recheck is the stand-in; everything else is the SDK over real storage.

const unused = () => Effect.die("A refused call reached app execution or file storage");
const crypto = Crypto.make({
  randomBytes: (size) => new Uint8Array(size),
  digest: (_algorithm, data) =>
    Effect.succeed(new Uint8Array(createHash("sha256").update(data).digest())),
});
const accounts = { app: { seats: [account] } };

/** The executor over the fixture's storage, with the host's app recheck as given. */
const withExecutor = <A, E>(
  appResolving: () => Effect.Effect<ReadonlySet<sdk.AccountId>, HookFailure>,
  work: (executor: sdk.Executor, calls: () => number) => Effect.Effect<A, E>,
  options: { device?: boolean } = {},
) =>
  withStorage((_db, database) =>
    Effect.gen(function* () {
      if (options.device === true) {
        // Bind the seat to a device: its calls must pass the machine-bound account gate first.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`insert into executor_account_targets
          (account, owner, revision, mode, enabled, device, device_name, binding, manifest_revision)
          values (${account}, ${owner}, 1, 'device', true, 'dev1', 'laptop', 'bind1', 'man1')`;
      }
      let rechecks = 0;
      const executor = yield* sdk.createExecutor({
        database,
        credentials: { encrypt: unused, decrypt: unused, fingerprint: unused },
        git: {
          history: unused,
          create: unused,
          head: unused,
          read: unused,
          commit: unused,
          blob: unused,
          file: unused,
          request: unused,
        },
        blobs: {
          get: unused,
          exists: unused,
          put: unused,
          remove: unused,
          list: unused,
          stream: unused,
        },
        runtime: sdk.runtimeAdapter({
          build: unused,
          skills: unused,
          inspect: unused,
          index: unused,
          query: unused,
          mutate: unused,
          webhook: unused,
          workflow: unused,
          mcpApp: unused,
          call: unused,
          connect: unused,
          checkAccount: unused,
          migrate: unused,
        }),
        hooks: {
          accountIdentityPlacements: () => Effect.succeed(new Map()),
          accountIdentityPlacement: () => Effect.succeed(null),
          userLinks: unused,
          appLinks: unused,
          sourceActorLost: unused,
          appResolving: () =>
            Effect.suspend(() => {
              rechecks++;
              return appResolving();
            }),
          removalResolving: unused,
          accountsResolving: unused,
          connectionCompleting: unused,
          appCreated: unused,
          appRemoving: unused,
          appAccountConnected: unused,
          accountCreated: unused,
          accountRemoving: unused,
        } as never,
      });
      return yield* work(executor, () => rechecks);
    }).pipe(
      Effect.provideService(Crypto.Crypto, crypto),
      Effect.provideService(sdk.CurrentActor, "user_member"),
    ),
  );

const callTool = (executor: sdk.Executor) =>
  Effect.exit(
    executor.tools.call({
      app: source,
      tool: sdk.ToolName.make("status"),
      kind: "query",
      input: {},
      accounts,
    }),
  );

/** The tag of a failed call and the HTTP status its error class declares. */
const answer = <A, E>(exit: Exit.Exit<A, E>) => {
  const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
  const schema = Option.isSome(error)
    ? (sdk as unknown as Record<string, { ast?: { annotations?: { httpApiStatus?: number } } }>)[
        (error.value as { _tag: string })._tag
      ]
    : undefined;
  return { tag: failureOf(exit), status: schema?.ast?.annotations?.httpApiStatus };
};

test("fixture: a call the recheck allows goes on to the seat's credentials", async () => {
  // The seat has no grant, so resolving it asks for a reconnect: the call got past every check.
  const result = await withExecutor(
    () => Effect.succeed(new Set([account])),
    (executor, rechecks) =>
      callTool(executor).pipe(
        Effect.map((exit) => ({ tag: failureOf(exit), rechecks: rechecks() })),
      ),
  );
  assert.equal(result.tag, "OAuthReconnectRequired:");
  assert.ok(result.rechecks > 0);
});

test("tools.ts resolve: the host refusing the app recheck reaches the call as AccessRefused (403)", async () => {
  const result = await withExecutor(
    () => Effect.fail(new sdk.AccessRefused()),
    (executor) => callTool(executor).pipe(Effect.map(answer)),
  );
  assert.deepEqual(result, { tag: "AccessRefused:", status: 403 });
});

test("tools.ts resolve: an account the recheck leaves out is AccessRefused (403), not storage", async () => {
  const result = await withExecutor(
    () => Effect.succeed(new Set()),
    (executor) => callTool(executor).pipe(Effect.map(answer)),
  );
  assert.deepEqual(result, { tag: "AccessRefused:", status: 403 });
});

test("tools.ts resolve: a storage fault in the recheck stays StorageError (500), never a refusal", async () => {
  const result = await withExecutor(
    () => Effect.fail(new sdk.StorageError()),
    (executor) => callTool(executor).pipe(Effect.map(answer)),
  );
  assert.deepEqual(result, { tag: "StorageError:", status: 500 });
});

test("tools.ts requireCloudCall: a device-bound seat the recheck leaves out is AccessRefused (403) at the gate", async () => {
  const result = await withExecutor(
    () => Effect.succeed(new Set()),
    (executor, rechecks) =>
      callTool(executor).pipe(Effect.map((exit) => ({ ...answer(exit), rechecks: rechecks() }))),
    { device: true },
  );
  // One recheck: the gate refused before the call resolved anything.
  assert.deepEqual(result, { tag: "AccessRefused:", status: 403, rechecks: 1 });
});

test("tools.ts requireCloudCall: a storage fault at the gate stays StorageError (500)", async () => {
  const result = await withExecutor(
    () => Effect.fail(new sdk.StorageError()),
    (executor, rechecks) =>
      callTool(executor).pipe(Effect.map((exit) => ({ ...answer(exit), rechecks: rechecks() }))),
    { device: true },
  );
  assert.deepEqual(result, { tag: "StorageError:", status: 500, rechecks: 1 });
});

test("tools.ts read-ahead recheck: a refusal read ahead is never used; the call checks again and is refused", async () => {
  const result = await withExecutor(
    () => Effect.fail(new sdk.AccessRefused()),
    (executor, rechecks) =>
      Effect.gen(function* () {
        const ahead = executor[sdk.PrefetchHost].invocation({
          app: source,
          owner,
          known: { accounts, hint: undefined },
        });
        yield* Effect.all(ahead.leaves, { concurrency: "unbounded", discard: true });
        const taken = yield* ahead.take;
        const read = rechecks();
        const live = callTool(executor).pipe(
          Effect.provideService(sdk.InvocationSelection, { app: source, owner, accounts }),
        );
        const call = yield* taken.invocation === undefined
          ? live
          : live.pipe(Effect.provideService(sdk.InvocationPrefetch, taken.invocation));
        return {
          used: taken.invocation !== undefined,
          aheadRan: read > 0,
          rechecks: rechecks(),
          call: answer(call),
        };
      }),
  );
  assert.equal(result.aheadRan, true);
  assert.equal(result.used, false);
  assert.ok(result.rechecks > 1, "the call rechecks on its own");
  assert.deepEqual(result.call, { tag: "AccessRefused:", status: 403 });
});

test("declarations.ts authorize: a kept result is never served to an actor the recheck refuses", async () => {
  const outcome = (appResolving: () => Effect.Effect<ReadonlySet<sdk.AccountId>, HookFailure>) =>
    withStorage((db) =>
      Effect.gen(function* () {
        const state = yield* snapshot(db, { app: source, accounts });
        const declarations = makeDeclarations({
          cache: makeDeclarationCache(),
          durable: undefined,
          background: undefined,
          resolveAccount: unused as never,
          accountUsable: () => Effect.void,
          crypto,
          lifecycle: { appResolving } as never,
        });
        return yield* Effect.exit(declarations.authorize(state)).pipe(Effect.map(failureOf));
      }).pipe(Effect.provideService(sdk.CurrentActor, "user_member")),
    );
  assert.equal(await outcome(() => Effect.succeed(new Set([account]))), "succeeded");
  assert.equal(await outcome(() => Effect.fail(new sdk.AccessRefused())), "AccessRefused:");
  assert.equal(await outcome(() => Effect.succeed(new Set())), "AccessRefused:");
  assert.equal(await outcome(() => Effect.fail(new sdk.StorageError())), "StorageError:");
});
