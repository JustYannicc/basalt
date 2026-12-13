import { Cause, Effect, Exit, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { pgliteLayer } from "../../.upstream/packages/fumadb-effect/src/pglite.ts";
import * as sdk from "../../.upstream/packages/sdk/src/core.ts";
import { database } from "../../.upstream/packages/sdk/src/implementation/database.ts";

// Real storage for the access-refused cases: a source app that reads seats and calls a target app.

export const owner = sdk.OwnerId.make("organization:access-refused");
export const source = sdk.AppId.make("app_source");
export const target = sdk.AppId.make("app_target");
export const account = sdk.AccountId.make("acc_seat");
export const definition = {
  name: "Fixture service",
  auth: {
    oauth: {
      type: "oauth2",
      authorizationUrl: "https://auth.example.test/authorize",
      tokenUrl: "https://auth.example.test/token",
      scopes: ["read"],
      response: {},
    },
  },
};
export const dependency = {
  scope: "app",
  cardinality: "one",
  tools: { accountView: { kind: "query" }, record: { kind: "mutation" } },
} as const;
export const sourceRequirements = {
  accounts: {
    seats: {
      scope: "app",
      provider: "prv_fixture",
      cardinality: "many",
      contributed: false,
      definition,
    },
  },
  dependencies: { accountView: dependency },
};

export const withStorage = <A, E>(
  work: (
    db: ReturnType<typeof database>,
    storage: Effect.Success<ReturnType<typeof sdk.makeExecutorStorage>>,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const storage = yield* sdk.makeExecutorStorage({ provider: "postgresql" });
        yield* storage.migrate;
        yield* Schema.decodeUnknownEffect(sdk.AppRequirements)(sourceRequirements);
        yield* sql`insert into executor_providers (id, definition)
          values ('prv_fixture', ${JSON.stringify(definition)})`;
        for (const [app, dpl, requirements] of [
          [source, "dpl_source", sourceRequirements],
          [target, "dpl_target", { accounts: {} }],
        ] as const) {
          yield* sql`insert into executor_deployments
            (id, code, owner, build, requirements, created_at, source_commit, file_count)
            values (${dpl}, ${`code_${app}`}, ${owner}, ${`bld_${app}`},
              ${JSON.stringify(requirements)}, now(), null, 1)`;
          yield* sql`insert into executor_apps
            (id, code, repository, owner, name, slug, active_deployment, copied_from, created_at)
            values (${app}, ${`code_${app}`}, null, ${owner}, ${app}, ${app.replace("_", "-")},
              ${dpl}, null, now())`;
        }
        yield* sql`insert into executor_accounts
          (id, owner, provider, method, label, encrypted_credentials, created_at)
          values (${account}, ${owner}, 'prv_fixture', 'oauth', 'Seat', ${new Uint8Array([1])}, now())`;
        return yield* work(database(storage), storage);
      }),
    ).pipe(Effect.provide(pgliteLayer())),
  );

/** What the host's access hooks fail with in these cases: a refusal or a storage fault. */
export type HookFailure = sdk.AccessRefused | sdk.StorageError;

export const failureOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return "succeeded";
  const error = Cause.findErrorOption(exit.cause);
  if (Option.isNone(error)) return `defect: ${Cause.pretty(exit.cause).split("\n")[0]}`;
  const { _tag, reason } = error.value as { _tag: string; reason?: string };
  return `${_tag}:${reason ?? ""}`;
};
