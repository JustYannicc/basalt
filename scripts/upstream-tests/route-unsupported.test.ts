import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { pgliteLayer } from "../../.upstream/packages/fumadb-effect/src/pglite.ts";
import type { AccountId, AppId } from "../../.upstream/packages/sdk/src/core.ts";
import {
  routePolicyCommands,
  stoppedPluginSubscriptions,
} from "../../.upstream/apps/hosted/server/src/implementation/route-policy-commands.ts";
import { migrateRoutePolicies } from "../../.upstream/apps/hosted/server/src/implementation/route-policy-store.ts";
import { availableProviderCapabilities } from "../../.upstream/apps/hosted/server/src/implementation/pool-provider-capabilities.ts";
import { pluginCalledCredentials } from "../../.upstream/apps/hosted/server/src/implementation/route-policies.ts";

const acc = (id: string) => id as AccountId;
const owner = { organization: "org-a", user: "user-a" };
const route = { account: acc("acc_device1") };
// Keyed as the host keys them: the provider's stored identity, then the method.
const plugins = new Map([
  ["prv_gemini geminiCli", "Gemini CLI"],
  ["prv_jev apiKey", "TypeSafe"],
]);
const allow = { route: () => Effect.void, target: () => Effect.void };
const gateway = { select: <A>(settings: A) => Effect.succeed(settings) };

/**
 * One organization with two pools. The person has two Gemini CLI subscriptions and a Codex one in
 * the main pool, one Gemini CLI subscription in the other pool, one whose sign-in is being removed
 * and one linked only to an ordinary app; a teammate has a Gemini CLI subscription too.
 */
const run = <A>(body: (sql: SqlClient.SqlClient) => Effect.Effect<A, unknown, never>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`create table organization (id text primary key, metadata text)`;
      yield* sql`create table "user" (id text primary key, name text)`;
      yield* sql`create table executor_accounts (id text primary key, provider text, method text)`;
      yield* sql`create table executor_account_acquisitions (account text, driver text, removal jsonb)`;
      yield* sql`create table hosted_account_access (account_id text primary key,
        organization_id text not null, creator_id text, kind text not null, personal_user_id text)`;
      yield* sql`create table hosted_app_account_links (app text, requirement text, subject text, account text)`;
      yield* sql`insert into organization values ('org-a', ${JSON.stringify({
        basaltPools: { main: { app: "app_pool" }, other: { app: "app_pool2" } },
      })})`;
      const accounts: [string, string, string, string, string, string | null][] = [
        ["acc_gem1", "prv_gemini", "geminiCli", "user-a", "app_pool", null],
        ["acc_gem2", "prv_gemini", "geminiCli", "user-a", "app_pool", null],
        ["acc_codex", "prv_openai", "codex", "user-a", "app_pool", null],
        ["acc_ts", "prv_jev", "apiKey", "user-a", "app_pool", null],
        ["acc_openaikey", "prv_openai", "apiKey", "user-a", "app_pool", null],
        ["acc_gem3", "prv_gemini", "geminiCli", "user-a", "app_pool2", null],
        ["acc_gemgone", "prv_gemini", "geminiCli", "user-a", "app_pool", '{"operation":"x"}'],
        ["acc_gemapp", "prv_gemini", "geminiCli", "user-a", "app_mail", null],
        ["acc_gemmate", "prv_gemini", "geminiCli", "user-b", "app_pool", null],
      ];
      yield* sql`insert into executor_accounts values ('acc_device1', 'prv_tailnet', 'device')`;
      for (const [id, provider, method, user, app, removal] of accounts) {
        yield* sql`insert into executor_accounts values (${id}, ${provider}, ${method})`;
        yield* sql`insert into executor_account_acquisitions values (${id}, 'basalt-home', ${removal}::jsonb)`;
        yield* sql`insert into hosted_account_access values (${id}, 'org-a', ${user}, 'personal', ${user})`;
        yield* sql`insert into hosted_app_account_links values (${app}, 'model', null, ${id})`;
      }
      yield* migrateRoutePolicies;
      return yield* body(sql);
    }).pipe(Effect.provide(pgliteLayer())) as Effect.Effect<A, unknown>,
  );

test("offered lists the plugin-provider subscriptions a route would stop", () =>
  run((sql) =>
    Effect.gen(function* () {
      const stopped = yield* stoppedPluginSubscriptions(sql, owner, route, plugins);
      // An ordinary API key of another provider shares TypeSafe's method and is not listed.
      assert.deepEqual(stopped, [
        { pool: "app_pool", provider: "Gemini CLI", count: 2 },
        { pool: "app_pool", provider: "TypeSafe", count: 1 },
        { pool: "app_pool2", provider: "Gemini CLI", count: 1 },
      ]);
    }),
  ));

test("a subscription a rule keeps direct is not listed, and nothing is listed without plugins", () =>
  run((sql) =>
    Effect.gen(function* () {
      const rules = routePolicyCommands(sql, owner, allow, gateway);
      yield* rules.save({
        target: { kind: "account", account: acc("acc_gem1") },
        route: "direct",
        origin: "person",
      });
      yield* rules.save({
        target: { kind: "app", app: "app_pool2" as AppId },
        route: "direct",
        origin: "person",
      });
      assert.deepEqual(yield* stoppedPluginSubscriptions(sql, owner, route, plugins), [
        { pool: "app_pool", provider: "Gemini CLI", count: 1 },
        { pool: "app_pool", provider: "TypeSafe", count: 1 },
      ]);
      assert.deepEqual(yield* stoppedPluginSubscriptions(sql, owner, route, new Map()), []);
    }),
  ));

/** Home plugins in the pool image that make no model calls of their own. */
const notProviders = new Set(["basalt-native-policy"]);

test("every provider plugin in the pool image is marked as making its credentials' calls", () => {
  const image = readFileSync(new URL("../../containers/pool/Dockerfile", import.meta.url), "utf8");
  const shipped = new Set(
    [...image.matchAll(/\/opt\/pool\/plugins\/([a-z0-9-]+)\.so/gu)].map((match) => match[1]!),
  );
  assert.ok(shipped.size > 0, "the image ships plugins");
  const providers = [...shipped].filter((plugin) => !notProviders.has(plugin)).sort();
  const marked = pluginCalledCredentials.map((credential) => credential.backend).sort();
  assert.deepEqual(marked, providers);
  // Each listed credential is one the pool really offers, with the same backend.
  for (const credential of pluginCalledCredentials)
    assert.ok(
      availableProviderCapabilities.some(
        (capability) =>
          capability.lab === credential.lab &&
          capability.method === credential.method &&
          capability.backend === credential.backend,
      ),
      `${credential.backend} is a pool credential`,
    );
});

test("the host decodes a routing value whose reason is route_unsupported", async () => {
  const { Schema } = await import("effect");
  const { AccountUsageRouting } =
    await import("../../.upstream/packages/apps/src/contracts/account-observation.ts");
  const { PoolAccountRouting } =
    await import("../../.upstream/apps/hosted/server/src/contracts/pool-usage.ts");
  const routing = {
    use: "blocked",
    eligible: false,
    reason: "route_unsupported",
    policy: "last_resort",
  };
  assert.deepEqual(Schema.decodeUnknownSync(AccountUsageRouting)(routing), routing);
  const pool = Schema.decodeUnknownSync(PoolAccountRouting)({
    accountSelectionPolicy: "balanced",
    usageCreditPolicy: "last_resort",
    canEdit: false,
    accounts: { acc_gem1: routing },
  });
  assert.equal(pool.accounts["acc_gem1" as never]?.reason, "route_unsupported");
});
