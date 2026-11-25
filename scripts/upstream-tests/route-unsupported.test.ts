import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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
import {
  imageProviderPlugins,
  pluginCalledCredentials,
  routedPluginProviders,
} from "../../.upstream/apps/hosted/server/src/implementation/route-policies.ts";

const acc = (id: string) => id as AccountId;
const owner = { organization: "org-a", user: "user-a" };
const route = { account: acc("acc_device1") };
// Keyed as the host keys them: the provider's stored identity, then the method. Which plugins are
// stopped is the host's list, tested below; this query only counts the names it is given.
const plugins = new Map([
  ["prv_gemini geminiCli", "Gemini CLI"],
  ["prv_jev apiKey", "Plugin B"],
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
      yield* sql`insert into executor_accounts values ('acc_device1', 'prv_tailnet', 'device'),
        ('acc_device2', 'prv_tailnet', 'device')`;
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
      // An ordinary API key of another provider shares Plugin B's method and is not listed.
      assert.deepEqual(stopped, [
        { pool: "app_pool", provider: "Gemini CLI", count: 2 },
        { pool: "app_pool", provider: "Plugin B", count: 1 },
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
        { pool: "app_pool", provider: "Plugin B", count: 1 },
      ]);
      assert.deepEqual(yield* stoppedPluginSubscriptions(sql, owner, route, new Map()), []);
    }),
  ));

test("a shared subscription counts for its creator, and switching on replaces the default", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* sql`update hosted_account_access set kind = 'shared', personal_user_id = null
        where account_id = 'acc_gem3'`;
      const rules = routePolicyCommands(sql, owner, allow, gateway);
      // An existing default through another route is what switching on replaces.
      yield* rules.switchOn({ account: acc("acc_device2"), exitId: "exit-2", whenDown: "stop" });
      // The person's own Everything rule sending direct ties, and a route beats direct.
      yield* rules.save({ target: { kind: "everything" }, route: "direct", origin: "person" });
      assert.deepEqual(yield* stoppedPluginSubscriptions(sql, owner, route, plugins), [
        { pool: "app_pool", provider: "Gemini CLI", count: 2 },
        { pool: "app_pool", provider: "Plugin B", count: 1 },
        { pool: "app_pool2", provider: "Gemini CLI", count: 1 },
      ]);
    }),
  ));

const sorted = (items: Iterable<string>) => [...new Set(items)].sort();

/** Home plugins in the pool image that make no model calls of their own. */
const notProviders = new Set(["basalt-native-policy"]);

test("every provider plugin in the pool image is either stopped by a route or proven to carry it", () => {
  // One instruction per line, so a copy split over continuation lines is read whole.
  const image = readFileSync(
    new URL("../../containers/pool/Dockerfile", import.meta.url),
    "utf8",
  ).replaceAll("\\\n", " ");
  assert.doesNotMatch(
    image,
    /^\s*WORKDIR\s+\/opt\/pool\/plugins/mu,
    "no relative copies into plugins",
  );
  assert.doesNotMatch(image, /-C\s+\/opt\/pool\/plugins/u, "no archive unpacked into plugins");
  // Anything put into the plugin directory must be one named plugin file; a directory copy or a
  // shell copy would add a plugin this list cannot see. Reading the directory, as probes do, is fine.
  const writes = image
    .split("\n")
    .filter((text) => /^\s*(COPY|ADD)\b/u.test(text) || /\b(cp|mv|install|ln)\s/u.test(text))
    .filter((text) => text.includes("/opt/pool/plugins"));
  assert.ok(writes.length > 0, "the image puts plugins in place");
  for (const line of writes)
    assert.match(
      line,
      /\/opt\/pool\/plugins\/[a-z0-9-]+\.so\s*$/u,
      `a named plugin: ${line.trim()}`,
    );
  const shipped = new Set(
    [...image.matchAll(/\/opt\/pool\/plugins\/([a-z0-9-]+)\.so/gu)].map((match) => match[1]!),
  );
  assert.ok(shipped.size > 0, "the image ships plugins");
  const providers = [...shipped].filter((plugin) => !notProviders.has(plugin)).sort();
  assert.deepEqual(sorted(imageProviderPlugins.map((credential) => credential.backend)), providers);
  // Each plugin is either stopped while routed or proven, never both, and proven names a plugin.
  const stopped = sorted(pluginCalledCredentials.map((credential) => credential.backend));
  assert.deepEqual(
    stopped.filter((backend) => routedPluginProviders.has(backend)),
    [],
  );
  assert.deepEqual(sorted([...stopped, ...routedPluginProviders]), providers);
  // Each listed credential is one the pool really offers, with the same backend.
  for (const credential of imageProviderPlugins)
    assert.ok(
      availableProviderCapabilities.some(
        (capability) =>
          capability.lab === credential.lab &&
          capability.method === credential.method &&
          capability.backend === credential.backend,
      ),
      `${credential.backend} is a pool credential`,
    );
  // And every pool credential on a plugin backend is listed, one to one, whatever its method.
  const listed = new Set(imageProviderPlugins.map((item) => `${item.lab} ${item.method}`));
  for (const capability of availableProviderCapabilities)
    if (capability.backend !== undefined && providers.includes(capability.backend))
      assert.ok(
        listed.has(`${capability.lab} ${capability.method}`),
        `${capability.lab} ${capability.method} on ${capability.backend} is listed`,
      );
  assert.equal(listed.size, imageProviderPlugins.length);
});

// The pool refuses and routes by its own lists; the switch card names by these. They must agree.
const poolList = new URL("../../src/pool/route-assignments.ts", import.meta.url);
test(
  "the backends named here are exactly the ones the pool refuses and the ones it routes",
  // Skips only while the pool's file is absent: once it exists, a missing list is a failure.
  { skip: existsSync(poolList) ? false : "the pool's plugin lists have not landed yet" },
  async () => {
    const pool = (await import(poolList.href)) as {
      pluginProviders?: Iterable<string>;
      routedPluginProviders?: Iterable<string>;
    };
    assert.ok(pool.pluginProviders, "the pool names the plugins it refuses");
    assert.ok(pool.routedPluginProviders, "the pool names the plugins it routes");
    assert.deepEqual(
      sorted(pool.pluginProviders),
      sorted(pluginCalledCredentials.map((credential) => credential.backend)),
    );
    assert.deepEqual(sorted(pool.routedPluginProviders), sorted(routedPluginProviders));
  },
);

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
