import assert from "node:assert/strict";
import { test } from "node:test";
import type { RouteOffer } from "../../.upstream/apps/hosted/server/src/contracts/route-policies.ts";
import type { AppId } from "../../.upstream/packages/sdk/src/core.ts";

const upstream = new URL("../../.upstream/", import.meta.url);
const {
  exitName,
  relayCity,
  routeCondition,
  routeOff,
  routeTone,
  rulesThrough,
  teammatesNoteShown,
  unsupportedNote,
  unsupportedRowText,
} = (await import(
  new URL("apps/hosted/web/src/implementation/pages/route-reading-state.ts", upstream).href
)) as typeof import("../../.upstream/apps/hosted/web/src/implementation/pages/route-reading-state.ts");

type Reading = RouteOffer["reading"];
const reading = (overrides: Partial<Reading>): Reading => ({
  state: "active",
  reason: null,
  exitName: "home-exit",
  tailnet: "example-tailnet",
  path: "direct",
  relayRegion: null,
  checkedAt: 0,
  whenDown: "stop",
  since: 0,
  deviceName: "signalbox",
  deviceId: null,
  keyExpiry: null,
  ...overrides,
});

test("each gateway state reads as the one condition the screens draw", () => {
  const cases: readonly [Partial<Reading>, string, string][] = [
    [{ state: "active" }, "active", "good"],
    [{ state: "down", reason: "route_exit_unreachable" }, "paused", "bad"],
    [{ state: "direct_fallback", reason: "route_exit_offline" }, "fallback", "warn"],
    [{ state: "off", reason: "route_off" }, "off", "off"],
    [{ state: "needs_login", reason: "route_needs_login" }, "signin", "warn"],
  ];
  for (const [overrides, condition, tone] of cases) {
    assert.equal(routeCondition(reading(overrides)), condition, JSON.stringify(overrides));
    assert.equal(routeTone(reading(overrides)), tone, JSON.stringify(overrides));
  }
});

test("an expired key asks for sign-in even while the gateway reports the route down", () => {
  assert.equal(routeCondition(reading({ state: "down", reason: "route_key_expired" })), "signin");
});

test("a relay region shows its city, and an unknown code shows as itself", () => {
  assert.equal(relayCity("fra"), "Frankfurt");
  assert.equal(relayCity("xyz"), "xyz");
});

test("the exit is named by the gateway first, then by the route's setting", () => {
  const exit = { id: "nodeHome", name: "home-exit", online: true, lastSeen: null };
  const offer = (name: string | null, chosen: typeof exit | null) =>
    ({ reading: reading({ exitName: name }), exit: chosen }) as Pick<
      RouteOffer,
      "reading" | "exit"
    > as RouteOffer;
  assert.equal(exitName(offer("office-exit", exit)), "office-exit");
  assert.equal(exitName(offer(null, exit)), "home-exit");
  assert.equal(exitName(offer(null, null)), "your exit node");
});

test("the pool list's teammates sentence shows only when the viewer's own routed subscription is shared", () => {
  const mine = { account: "acc_mine", linkedBy: { id: "viewer" } };
  const theirs = { account: "acc_theirs", linkedBy: { id: "teammate" } };
  const shown = (links: readonly (typeof mine)[], routed: readonly string[]) =>
    teammatesNoteShown(links, "viewer", new Set(routed));
  assert.equal(
    shown([mine, theirs], ["acc_mine"]),
    true,
    "own link routed and a teammate's link present",
  );
  assert.equal(shown([mine], ["acc_mine"]), false, "viewer alone with a routed link");
  assert.equal(shown([mine, theirs], []), false, "teammate present, viewer's links unrouted");
  assert.equal(shown([mine, theirs], ["acc_theirs"]), false, "only the teammate's link routed");
  assert.equal(
    teammatesNoteShown([mine, theirs], undefined, new Set(["acc_mine"])),
    false,
    "no viewer",
  );
});

test("switching on says which subscriptions stop because they can't use the route yet", () => {
  const pools: Record<string, string> = { app_pool: "Example pool", app_team: "Team pool" };
  const name = (pool: string) => pools[pool] ?? pool;
  const app = (id: string) => id as AppId;
  const gemini = (pool: string, count: number) => ({
    pool: app(pool),
    provider: "Gemini CLI",
    count,
  });
  assert.equal(unsupportedNote([], name), undefined, "nothing stops, nothing said");
  assert.equal(
    unsupportedNote([gemini("app_pool", 1)], name),
    "While routing is on, your Gemini CLI subscription in Example pool sends nothing: it can't use your route yet.",
  );
  assert.equal(
    unsupportedNote([gemini("app_pool", 2)], name),
    "While routing is on, your Gemini CLI subscriptions in Example pool send nothing: they can't use your route yet.",
  );
  assert.equal(
    unsupportedNote([gemini("app_pool", 1), gemini("app_team", 1)], name),
    "While routing is on, your Gemini CLI subscriptions in Example pool and Team pool send nothing: they can't use your route yet.",
  );
  assert.equal(
    unsupportedNote(
      [gemini("app_pool", 1), { pool: app("app_pool"), provider: "TypeSafe", count: 1 }],
      name,
    ),
    "While routing is on, your Gemini CLI and TypeSafe subscriptions in Example pool send nothing: they can't use your route yet.",
  );
});

test("a pool row says why it doesn't use a subscription, in the reader's words", () => {
  assert.equal(unsupportedRowText(true), "Not used · can't use your route yet");
  assert.equal(unsupportedRowText(false), "Not used · can't use its owner's route yet");
});

test("a route is off only while no exit is selected and the gateway says off", () => {
  const exit = { id: "nodeHome", name: "home-exit", online: false, lastSeen: null };
  const offer = (selected: typeof exit | null, state: Reading["state"]) =>
    ({ exit: selected, reading: reading({ state }) }) as Pick<
      RouteOffer,
      "reading" | "exit"
    > as RouteOffer;
  assert.equal(routeOff(offer(null, "off")), true);
  // An exit that went missing keeps its selection: the route is down, not off.
  assert.equal(routeOff(offer(exit, "down")), false);
  assert.equal(routeOff(offer(null, "down")), false);
});

test("only active rules through the route count as using it", () => {
  const rules = [
    { revoked: false, route: { account: "acc_route" } },
    { revoked: true, route: { account: "acc_route" } },
    { revoked: false, route: "direct" as const },
    { revoked: false, route: { account: "acc_other" } },
    { revoked: false, route: { account: "acc_route" } },
  ];
  assert.equal(rulesThrough(rules, "acc_route"), 2);
  assert.equal(rulesThrough(rules, "acc_none"), 0);
});
