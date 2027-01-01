import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Crypto, Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { pgliteLayer } from "../../.upstream/packages/fumadb-effect/src/pglite.ts";
import * as sdk from "../../.upstream/packages/sdk/src/core.ts";
import { storedApp, storedVersion } from "../../.upstream/packages/sdk/src/implementation/apps.ts";
import { checkInteractiveAccount } from "../../.upstream/packages/sdk/src/implementation/interactive-check.ts";
import { AccountUseRefused } from "../../.upstream/packages/sdk/src/implementation/oauth.ts";
import {
  account,
  failureOf,
  type HookFailure,
  owner,
  source,
  withStorage,
} from "./access-refused-fixture.ts";

// An account check belongs to the account; a refusal of whoever runs it belongs to that caller.
// The check hands a StorageError (HTTP 500) back to its caller and records everything else on the
// account for every viewer, so a refusal must reach it as a StorageError, as it always has.

test("interactive-check checkInteractiveAccount: a refused use reaches the check as StorageError", async () => {
  const outcome = await withStorage((db) =>
    Effect.gen(function* () {
      const app = yield* storedApp(db, { app: source });
      const version = yield* storedVersion(db, app);
      return failureOf(
        yield* Effect.exit(
          checkInteractiveAccount(
            db,
            { connect: () => Effect.die("refused before connect") } as never,
            // As oauth.ts refuses an account or an evaluation the host refused.
            (() => Effect.fail(new AccountUseRefused())) as never,
            {
              appLinks: () => Effect.succeed([{ requirement: "seats", account }]),
              userLinks: () => Effect.succeed([]),
            } as never,
            {
              app: source,
              version,
              acquired: { app: source, slot: "seats", ref: "ref_1" },
              method: "oauth",
              deadline: Date.now() + 60_000,
            } as never,
          ).pipe(Effect.provideService(sdk.CurrentActor, undefined)),
        ),
      );
    }),
  );
  assert.equal(outcome, "StorageError:");
});

// The tools probe: a secrets seat whose credential check passes, so the account check goes on to
// load the app's tools, which rechecks the app as the caller; that recheck is the stand-in.
const secrets = {
  name: "Fixture service",
  auth: {
    key: {
      type: "secrets",
      label: "Key",
      fields: { type: "object", properties: { token: { type: "string" } } },
    },
  },
};
const healthRequirements = {
  accounts: {
    seats: {
      scope: "app",
      provider: "prv_secret",
      cardinality: "many",
      contributed: false,
      health: true,
      definition: secrets,
    },
  },
};
const unused = () => Effect.die("unused");
const crypto = Crypto.make({
  randomBytes: (size) => new Uint8Array(size),
  digest: (_algorithm, data) =>
    Effect.succeed(new Uint8Array(createHash("sha256").update(data).digest())),
});

/** Check the seat through the executor; the result, the rechecks made and the rows recorded. */
const accountCheck = (
  appResolving: () => Effect.Effect<ReadonlySet<string>, HookFailure | sdk.AppNotFound>,
) => {
  let rechecks = 0;
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const storage = yield* sdk.makeExecutorStorage({ provider: "postgresql" });
        yield* storage.migrate;
        yield* sql`insert into executor_providers (id, definition)
          values ('prv_secret', ${JSON.stringify(secrets)})`;
        yield* sql`insert into executor_deployments
          (id, code, owner, build, requirements, created_at, source_commit, file_count)
          values ('dpl_h', 'code_h', ${owner}, 'bld_h', ${JSON.stringify(healthRequirements)},
            now(), null, 1)`;
        yield* sql`insert into executor_apps
          (id, code, repository, owner, name, slug, active_deployment, copied_from, created_at)
          values ('app_h', 'code_h', null, ${owner}, 'app_h', 'app-h', 'dpl_h', null, now())`;
        yield* sql`insert into executor_accounts
          (id, owner, provider, method, label, encrypted_credentials, created_at)
          values ('acc_h', ${owner}, 'prv_secret', 'key', 'Seat', ${new Uint8Array([1])}, now())`;
        const executor = yield* sdk.createExecutor({
          database: storage,
          credentials: {
            encrypt: unused,
            decrypt: () => Effect.succeed(Redacted.make({ token: "t" })),
            fingerprint: unused,
          },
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
            inspect: () => Effect.die("probe reached the catalog"),
            index: unused,
            query: unused,
            mutate: unused,
            webhook: unused,
            workflow: unused,
            mcpApp: unused,
            call: unused,
            connect: unused,
            checkAccount: () => Effect.succeed({}),
            migrate: unused,
          } as never),
          hooks: {
            accountIdentityPlacements: () => Effect.succeed(new Map()),
            accountIdentityPlacement: () => Effect.succeed(null),
            userLinks: () => Effect.succeed([]),
            appLinks: () => Effect.succeed([{ requirement: "seats", account: "acc_h" }]),
            sourceActorLost: unused,
            appResolving: () =>
              Effect.suspend(() => {
                rechecks++;
                return appResolving();
              }),
            removalResolving: unused,
            accountsResolving: (accounts: readonly { readonly id: string }[]) =>
              Effect.succeed(new Set(accounts.map((entry) => entry.id))),
            connectionCompleting: unused,
            appCreated: unused,
            appRemoving: unused,
            appAccountConnected: unused,
            accountCreated: unused,
            accountRemoving: unused,
          } as never,
        } as never);
        const exit = yield* Effect.exit(
          executor.accounts.check({ account: "acc_h", owner, apps: ["app_h"] } as never),
        );
        const rows = yield* sql<{ status: string }>`select status from executor_account_checks`;
        return { outcome: failureOf(exit), rechecks, rows: rows.map((row) => row.status) };
      }).pipe(
        Effect.provideService(Crypto.Crypto, crypto),
        Effect.provideService(sdk.CurrentActor, "user_member"),
      ),
    ).pipe(Effect.provide(pgliteLayer())),
  );
};

test("fixture: an allowed recheck takes the tools probe on to the app's catalog", async () => {
  const result = await accountCheck(() => Effect.succeed(new Set(["acc_h"])));
  assert.deepEqual(result, {
    outcome: "defect: Error: probe reached the catalog",
    rechecks: 1,
    rows: [],
  });
});

test("fixture: a probe failure it can't place records the check, as a refusal did before", async () => {
  const result = await accountCheck(() =>
    Effect.fail(new sdk.AppNotFound({ app: "app_h" } as never)),
  );
  assert.equal(result.rechecks, 1);
  assert.deepEqual(result.rows, ["healthy"]);
});

test("create.ts tools probe: the probe's refused recheck stops the check as StorageError and records nothing", async () => {
  const result = await accountCheck(() => Effect.fail(new sdk.AccessRefused()));
  assert.deepEqual(result, { outcome: "StorageError:", rechecks: 1, rows: [] });
});

test("create.ts tools probe: an account the recheck leaves out stops the check as StorageError", async () => {
  const result = await accountCheck(() => Effect.succeed(new Set()));
  assert.deepEqual(result, { outcome: "StorageError:", rechecks: 1, rows: [] });
});
