import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { pgliteLayer } from "../../.upstream/packages/fumadb-effect/src/pglite.ts";
import type { AccountId, AppId } from "../../.upstream/packages/sdk/src/core.ts";

const acc = (id: string) => id as AccountId;
const appId = (id: string) => id as AppId;

const upstream = new URL("../../.upstream/", import.meta.url);
const implementation = "apps/hosted/server/src/implementation/";
const { routePolicyCommands, revokeRoutePoliciesThrough, resolveRoutesForAccounts, routeOwnerId } =
  (await import(
    new URL(`${implementation}route-policy-commands.ts`, upstream).href
  )) as typeof import("../../.upstream/apps/hosted/server/src/implementation/route-policy-commands.ts");
const { migrateRoutePolicies, routePolicyRevision } = (await import(
  new URL(`${implementation}route-policy-store.ts`, upstream).href
)) as typeof import("../../.upstream/apps/hosted/server/src/implementation/route-policy-store.ts");
const { resolveRoute, routeSpecificity } = (await import(
  new URL(`${implementation}route-policy-evaluation.ts`, upstream).href
)) as typeof import("../../.upstream/apps/hosted/server/src/implementation/route-policy-evaluation.ts");
const { offeredExits } = (await import(
  new URL(`${implementation}route-policies.ts`, upstream).href
)) as typeof import("../../.upstream/apps/hosted/server/src/implementation/route-policies.ts");
const { RouteNotPermitted, RouteUnavailable } = (await import(
  new URL("apps/hosted/server/src/contracts/route-policies.ts", upstream).href
)) as typeof import("../../.upstream/apps/hosted/server/src/contracts/route-policies.ts");

type Policy = Parameters<typeof resolveRoute>[0][number];
type Settings = { account: AccountId; exitId: string | null; whenDown: "stop" | "direct" };

const owner = { organization: "org-a", user: "user-a" };
const teammate = { organization: "org-a", user: "user-b" };
// Accounts and exits are fixtures; nothing names a real tailnet or device.
const home = { account: acc("acc_tailnet1") } as const;
const office = { account: acc("acc_tailnet2") } as const;
const allow = { route: () => Effect.void, target: () => Effect.void };

/** The gateway stand-in: it records every selection and can refuse like a stopped container. */
const gateway = (refuse = false) => {
  const selected: Settings[] = [];
  return {
    selected,
    select: (settings: Settings): Effect.Effect<Settings, InstanceType<typeof RouteUnavailable>> =>
      refuse
        ? Effect.fail(new RouteUnavailable())
        : Effect.sync(() => {
            selected.push(settings);
            return settings;
          }),
  };
};

const run = <A, E>(body: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, never>): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`create table organization (id text primary key)`;
      yield* sql`create table "user" (id text primary key, name text)`;
      yield* sql`create table hosted_account_access (account_id text primary key,
        organization_id text not null, creator_id text, kind text not null, personal_user_id text)`;
      yield* sql`insert into organization values ('org-a')`;
      yield* sql`insert into "user" values ('user-a', 'Person A'), ('user-b', 'Person B')`;
      // Rules lock the route account's row, so the route accounts exist as saved accounts.
      yield* sql`create table executor_accounts (id text primary key)`;
      yield* sql`insert into executor_accounts values ('acc_tailnet1'), ('acc_tailnet2')`;
      yield* migrateRoutePolicies;
      return yield* body(sql);
    }).pipe(Effect.provide(pgliteLayer())),
  );

const commands = (sql: SqlClient.SqlClient, who = owner, routes = gateway()) =>
  routePolicyCommands(sql, who, allow, routes);
const rows = (sql: SqlClient.SqlClient) =>
  sql<{ count: string }>`select count(*)::text as count from hosted_route_policies`.pipe(
    Effect.map((result) => Number(result[0]!.count)),
  );

test("switching on selects the exit, then writes exactly one default rule", () =>
  run((sql) =>
    Effect.gen(function* () {
      const routes = gateway();
      const rules = commands(sql, owner, routes);
      const first = yield* rules.switchOn({ ...home, exitId: "exit-home", whenDown: "stop" });
      assert.deepEqual(
        [first.origin, first.target, first.route, first.revision],
        ["default", { kind: "everything" }, home, 1],
      );
      const again = yield* rules.switchOn({ ...home, exitId: "exit-other", whenDown: "direct" });
      assert.equal(again.revision, 1);
      const moved = yield* rules.switchOn({ ...office, exitId: "exit-office", whenDown: "stop" });
      assert.deepEqual([moved.id, moved.route, moved.revision], [first.id, office, 2]);
      assert.equal(yield* rows(sql), 1);
      assert.deepEqual(routes.selected, [
        { ...home, exitId: "exit-home", whenDown: "stop" },
        { ...home, exitId: "exit-other", whenDown: "direct" },
        { ...office, exitId: "exit-office", whenDown: "stop" },
      ]);
      const resolved = yield* rules.resolve({ app: appId("app_any") });
      assert.deepEqual([resolved.route, resolved.policyId], [office, first.id]);
    }),
  ));

test("a refused selection writes nothing", () =>
  run((sql) =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(
        commands(sql, owner, gateway(true)).switchOn({
          ...home,
          exitId: "exit-home",
          whenDown: "stop",
        }),
      );
      assert.equal(refused._tag, "RouteUnavailable");
      assert.equal(refused.message, "route_gateway_unavailable");
      assert.equal(yield* rows(sql), 0);
    }),
  ));

test("editing the default row changes what resolve returns", () =>
  run((sql) =>
    Effect.gen(function* () {
      const rules = commands(sql);
      const row = yield* rules.switchOn({ ...home, exitId: "exit-home", whenDown: "stop" });
      const before = yield* rules.resolve({});
      const edited = yield* rules.save({
        id: row.id,
        revision: row.revision,
        target: { kind: "everything" },
        route: "direct",
        origin: "default",
      });
      const after = yield* rules.resolve({});
      assert.deepEqual(before.route, home);
      assert.equal(after.route, "direct");
      assert.equal(after.policyId, edited.id);
      assert.ok(after.revision > before.revision);
      const stale = yield* Effect.flip(
        rules.save({ ...edited, id: row.id, revision: row.revision }),
      );
      assert.equal(stale._tag, "RoutePolicyConflict");
    }),
  ));

test("switching off and revoking restore direct, and history records every change", () =>
  run((sql) =>
    Effect.gen(function* () {
      const routes = gateway();
      const rules = commands(sql, owner, routes);
      const row = yield* rules.switchOn({ ...home, exitId: "exit-home", whenDown: "stop" });
      // A route that is not the default's still ends with no exit, and the other default stays.
      assert.deepEqual(yield* rules.switchOff(office), { policy: null });
      assert.deepEqual(routes.selected.at(-1), { ...office, exitId: null, whenDown: "stop" });
      assert.equal((yield* rules.resolve({})).policyId, row.id);
      const off = yield* rules.switchOff(home);
      assert.equal(off.policy?.revoked, true);
      assert.deepEqual(routes.selected.at(-1), { ...home, exitId: null, whenDown: "stop" });
      assert.equal((yield* rules.resolve({})).route, "direct");
      const back = yield* rules.switchOn({ ...home, exitId: "exit-home", whenDown: "stop" });
      assert.equal(back.id, row.id);
      const app = yield* rules.save({
        target: { kind: "app", app: appId("app_mail") },
        route: home,
        origin: "person",
      });
      const revoked = yield* rules.revoke(app.id, app.revision);
      assert.equal(revoked.revoked, true);
      assert.equal((yield* rules.resolve({ app: appId("app_mail") })).policyId, row.id);
      assert.deepEqual(
        (yield* rules.history(row.id)).items.map((item) => [
          item.action,
          item.cause,
          item.actorName,
        ]),
        [
          ["created", "switched_on", "Person A"],
          ["revoked", "switched_off", "Person A"],
          ["restored", "switched_on", "Person A"],
        ],
      );
      assert.deepEqual(
        (yield* rules.history(app.id)).items.map((item) => [item.action, item.cause]),
        [
          ["created", "person"],
          ["revoked", "person"],
        ],
      );
    }),
  ));

test("setting the route's exit changes no rule", () =>
  run((sql) =>
    Effect.gen(function* () {
      const routes = gateway();
      const rules = commands(sql, owner, routes);
      yield* rules.switchOn({ ...home, exitId: "exit-home", whenDown: "stop" });
      const revision = yield* rules.revision;
      const set = yield* rules.setRoute({ ...home, exitId: "exit-other", whenDown: "direct" });
      assert.deepEqual(set, { ...home, exitId: "exit-other", whenDown: "direct" });
      assert.equal(yield* rules.revision, revision);
    }),
  ));

test("a route the caller does not own is refused and nothing is selected or written", () =>
  run((sql) =>
    Effect.gen(function* () {
      const routes = gateway();
      const rules = routePolicyCommands(
        sql,
        owner,
        { route: () => Effect.fail(new RouteNotPermitted()), target: () => Effect.void },
        routes,
      );
      for (const refused of [
        yield* Effect.flip(rules.switchOn({ ...home, exitId: "exit-home", whenDown: "stop" })),
        yield* Effect.flip(rules.setRoute({ ...home, exitId: "exit-home", whenDown: "stop" })),
        yield* Effect.flip(
          rules.save({ target: { kind: "everything" }, route: home, origin: "person" }),
        ),
      ]) {
        assert.equal(refused._tag, "RouteNotPermitted");
        assert.equal(refused.message, "route_not_permitted");
      }
      assert.deepEqual(routes.selected, []);
      assert.equal(yield* rows(sql), 0);
    }),
  ));

test("rules are personal: one owner's rules never decide another owner's calls", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* commands(sql).switchOn({ ...home, exitId: "exit-home", whenDown: "stop" });
      assert.equal((yield* commands(sql, teammate).resolve({})).route, "direct");
      assert.deepEqual((yield* commands(sql, teammate).list()).policies, []);
    }),
  ));

test("disconnecting a route account revokes every rule through it and says why", () =>
  run((sql) =>
    Effect.gen(function* () {
      const rules = commands(sql);
      const row = yield* rules.switchOn({ ...home, exitId: "exit-home", whenDown: "stop" });
      const other = yield* rules.save({
        target: { kind: "app", app: appId("app_mail") },
        route: office,
        origin: "person",
      });
      const before = yield* routePolicyRevision(sql);
      assert.equal(yield* sql.withTransaction(revokeRoutePoliciesThrough(sql, home.account)), 1);
      assert.ok((yield* routePolicyRevision(sql)) > before);
      const listed = yield* rules.list();
      assert.equal(listed.policies.find((rule) => rule.id === row.id)?.revoked, true);
      assert.equal(listed.policies.find((rule) => rule.id === other.id)?.revoked, false);
      assert.equal((yield* rules.history(row.id)).items.at(-1)?.cause, "account_removed");
      assert.deepEqual(
        (yield* rules.list(office.account)).policies.map((rule) => rule.id),
        [other.id],
      );
    }),
  ));

test("a pool credential resolves under its contributor's rules, and an unknown one goes direct", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* sql`insert into hosted_account_access values
        ('acc_creda', 'org-a', 'user-a', 'personal', 'user-a'),
        ('acc_credb', 'org-a', 'user-b', 'shared', null)`;
      yield* commands(sql).save({
        target: { kind: "account", account: acc("acc_creda") },
        route: home,
        origin: "person",
      });
      yield* commands(sql, teammate).switchOn({
        ...office,
        exitId: "exit-office",
        whenDown: "direct",
      });
      const all = yield* resolveRoutesForAccounts(
        sql,
        [acc("acc_creda"), acc("acc_credb"), acc("acc_unknown")],
        "app_pool",
      );
      const a = all.get(acc("acc_creda"))!;
      assert.deepEqual([a.route, a.owner], [home, routeOwnerId(owner)]);
      assert.equal(a.owner, "org/org-a/user/user-a");
      const b = all.get(acc("acc_credb"))!;
      assert.deepEqual([b.route, b.owner], [office, routeOwnerId(teammate)]);
      // An account nobody owns has no entry, so the pool answers it direct with no owner.
      assert.equal(all.has(acc("acc_unknown")), false);
    }),
  ));

test("a person can edit the default rule but never create a second one", () =>
  run((sql) =>
    Effect.gen(function* () {
      const rules = commands(sql);
      const row = yield* rules.switchOn({ ...home, exitId: "exit-home", whenDown: "stop" });
      const made = yield* Effect.flip(
        rules.save({ target: { kind: "everything" }, route: office, origin: "default" }),
      );
      assert.equal(made._tag, "RoutePolicyInvalid");
      const edited = yield* rules.save({
        id: row.id,
        revision: row.revision,
        target: { kind: "app", app: appId("app_mail") },
        route: home,
        origin: "person",
      });
      assert.equal(edited.origin, "default");
      // The database refuses a second default row for the same person outright.
      const second = yield* Effect.flip(
        sql`insert into hosted_route_policies (id, organization_id, owner_id, revision, definition)
          values ('other', 'org-a', 'user-a', 1, ${JSON.stringify({ ...row, id: "other" })}::jsonb)`,
      );
      assert.match(
        String(second.cause ?? second),
        /UniqueViolation|hosted_route_policies_one_default/u,
      );
      assert.equal(yield* rows(sql), 1);
    }),
  ));

test("switching on with no exit is refused and nothing is selected or written", () =>
  run((sql) =>
    Effect.gen(function* () {
      const routes = gateway();
      const refused = yield* Effect.flip(
        commands(sql, owner, routes).switchOn({ ...home, exitId: null, whenDown: "stop" }),
      );
      assert.equal(refused._tag, "RoutePolicyInvalid");
      assert.deepEqual(routes.selected, []);
      assert.equal(yield* rows(sql), 0);
    }),
  ));

test("switching off asks the gateway first, so a refusal keeps the rule and a retry works", () =>
  run((sql) =>
    Effect.gen(function* () {
      const row = yield* commands(sql).switchOn({ ...home, exitId: "exit-home", whenDown: "stop" });
      const refused = yield* Effect.flip(commands(sql, owner, gateway(true)).switchOff(home));
      assert.equal(refused._tag, "RouteUnavailable");
      assert.equal((yield* commands(sql).resolve({})).policyId, row.id);
      const routes = gateway();
      const off = yield* commands(sql, owner, routes).switchOff(home);
      assert.equal(off.policy?.revoked, true);
      assert.deepEqual(routes.selected, [{ ...home, exitId: null, whenDown: "stop" }]);
    }),
  ));

/** A gateway stand-in that runs `meanwhile` inside one selection, as a second tab would. */
const interleaving = (when: (settings: Settings) => boolean) => {
  const selected: Settings[] = [];
  let meanwhile: Effect.Effect<unknown, Error> | undefined;
  return {
    selected,
    during: (effect: Effect.Effect<unknown, Error>) => {
      meanwhile = effect;
    },
    select: (settings: Settings) =>
      Effect.gen(function* () {
        selected.push(settings);
        if (meanwhile && when(settings)) {
          const run = meanwhile;
          meanwhile = undefined;
          yield* Effect.orDie(run);
        }
        return settings;
      }),
  };
};

test("a switch-off that runs while a switch-on selects wins: no default through a route with no exit", () =>
  run((sql) =>
    Effect.gen(function* () {
      const routes = interleaving((settings) => settings.exitId !== null);
      const rules = commands(sql, owner, routes);
      routes.during(rules.switchOff(home));
      const refused = yield* Effect.flip(
        rules.switchOn({ ...home, exitId: "exit-home", whenDown: "stop" }),
      );
      assert.equal(refused._tag, "RoutePolicyConflict");
      assert.deepEqual(routes.selected.at(-1), { ...home, exitId: null, whenDown: "stop" });
      assert.equal((yield* rules.resolve({})).route, "direct");
      // Switching on again, alone, works.
      yield* rules.switchOn({ ...home, exitId: "exit-home", whenDown: "stop" });
      assert.equal((yield* rules.resolve({})).route !== "direct", true);
    }),
  ));

test("a switch-on that runs while a switch-off selects leaves the exit on and no default, and says so", () =>
  run((sql) =>
    Effect.gen(function* () {
      const routes = interleaving((settings) => settings.exitId === null);
      const rules = commands(sql, owner, routes);
      yield* rules.switchOn({ ...home, exitId: "exit-home", whenDown: "stop" });
      routes.during(rules.switchOn({ ...home, exitId: "exit-home", whenDown: "stop" }));
      yield* rules.switchOff(home);
      // The gateway holds the exit, the default is revoked: on, with nothing sent by default.
      assert.deepEqual(routes.selected.at(-1), { ...home, exitId: "exit-home", whenDown: "stop" });
      assert.equal((yield* rules.resolve({})).route, "direct");
      // The Routes section derives on and off from the gateway's exit, never from the default.
      const exit = { id: "exit-home", name: "exit", online: true, lastSeen: null };
      const offer = offeredExits(
        { exits: [exit], selected: { exitId: "exit-home", whenDown: "stop" } },
        {
          state: "active",
          reason: null,
          exitName: "exit",
          path: "direct",
          relayRegion: null,
          checkedAt: 1,
          whenDown: "stop",
          tailnet: null,
          since: 1,
          deviceName: null,
          deviceId: null,
          keyExpiry: null,
        },
      );
      assert.deepEqual(offer.exit, exit);
    }),
  ));

test("a rule cannot point at a route account that no longer exists", () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* sql`delete from executor_accounts where id = 'acc_tailnet2'`;
      const refused = yield* Effect.flip(
        commands(sql).save({ target: { kind: "everything" }, route: office, origin: "person" }),
      );
      assert.equal(refused._tag, "RouteNotPermitted");
      assert.equal(yield* rows(sql), 0);
    }),
  ));

test("the pool's revision grows by one with every committed change", () =>
  run((sql) =>
    Effect.gen(function* () {
      const start = yield* routePolicyRevision(sql);
      const rules = commands(sql);
      yield* rules.switchOn({ ...home, exitId: "exit-home", whenDown: "stop" });
      yield* rules.switchOff(home);
      yield* commands(sql, teammate).save({
        target: { kind: "everything" },
        route: "direct",
        origin: "person",
      });
      assert.equal(yield* routePolicyRevision(sql), start + 3);
    }),
  ));

const rule = (id: string, fields: Partial<Policy>): Policy => ({
  id,
  target: { kind: "everything" },
  route: home,
  origin: "person",
  revision: 1,
  revoked: false,
  actor: owner.user,
  updatedAt: 0,
  ...fields,
});

test("the most specific rule wins in the documented order", () => {
  const ranked = [
    rule("1-everything", {}),
    rule("2-workflow-everything", { workflow: "nightly" }),
    rule("3-app", { target: { kind: "app", app: appId("app_mail") } }),
    rule("4-workflow-app", {
      target: { kind: "app", app: appId("app_mail") },
      workflow: "nightly",
    }),
    rule("5-account", { target: { kind: "account", account: acc("acc_creda") } }),
    rule("6-workflow-account", {
      target: { kind: "account", account: acc("acc_creda") },
      workflow: "nightly",
    }),
  ];
  const ranks = ranked.map(routeSpecificity);
  assert.deepEqual(
    ranks,
    [...ranks].sort((a, b) => a - b),
  );
  assert.equal(new Set(ranks).size, ranked.length);
  const call = { app: appId("app_mail"), account: acc("acc_creda"), workflow: "nightly" };
  for (let top = ranked.length; top > 0; top--)
    assert.equal(resolveRoute(ranked.slice(0, top), call, 0).policyId, ranked[top - 1]!.id);
  assert.equal(resolveRoute(ranked, { app: appId("app_other") }, 0).policyId, "1-everything");
  assert.equal(
    resolveRoute(ranked, { app: appId("app_mail"), workflow: "other" }, 0).policyId,
    "3-app",
  );
  assert.deepEqual(resolveRoute([], call, 7), { route: "direct", policyId: null, revision: 7 });
  assert.equal(resolveRoute([rule("x", { revoked: true })], call, 0).policyId, null);
});

test("equally specific rules that disagree pick a route over direct", () => {
  const routed = rule("b-routed", {});
  const direct = rule("a-direct", { route: "direct" });
  assert.equal(resolveRoute([direct, routed], {}, 0).policyId, "b-routed");
  assert.equal(resolveRoute([routed, direct], {}, 0).policyId, "b-routed");
});
