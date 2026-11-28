import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolRouteReading } from "../contract.ts";
import { routeLine } from "./route-line.ts";

const now = Date.UTC(2026, 10, 22, 13, 33);
const reading = (overrides: Partial<PoolRouteReading>): PoolRouteReading => ({
  state: "active",
  reason: null,
  exitName: "home-exit",
  path: "direct",
  relayRegion: null,
  since: now - 26 * 60_000,
  ...overrides,
});

test("an active route names its exit and nothing else", () => {
  assert.deepEqual(routeLine(reading({}), now), {
    tone: "good",
    lead: "Models and tools via home-exit",
    rest: undefined,
  });
});

test("a route down with Stop says work is paused, and since when", () => {
  const line = routeLine(reading({ state: "down", reason: "route_exit_unreachable" }), now);
  assert.equal(line.tone, "bad");
  assert.equal(line.lead, "Route down — paused");
  assert.match(line.rest ?? "", /^home-exit since \d{2}:\d{2}$/u);
});

test("a fallback says the direct connection is in use", () => {
  const line = routeLine(reading({ state: "direct_fallback" }), now);
  assert.equal(line.lead, "Direct (route down)");
  assert.equal(line.tone, "warn");
});

test("an expired key asks for sign-in whatever the route's state says", () => {
  for (const state of ["down", "needs_login"] as const)
    assert.equal(
      routeLine(reading({ state, reason: "route_key_expired" }), now).lead,
      "Sign in again",
    );
});

test("a change on an earlier day shows its date", () => {
  const line = routeLine(reading({ state: "down", since: now - 3 * 86_400_000 }), now);
  assert.match(line.rest ?? "", /since \d{2}\.\d{2}\.\d{4} \d{2}:\d{2}$/u);
});

test("an off route pauses the routed subscription, without naming an exit", () => {
  assert.deepEqual(routeLine(reading({ state: "off", exitName: null }), now), {
    tone: "bad",
    lead: "Route off · paused",
    rest: undefined,
  });
});

test("a route nobody could ask shows no exit or time", () => {
  const line = routeLine(
    reading({ state: "down", reason: "route_gateway_unavailable", exitName: null }),
    now,
  );
  assert.deepEqual(line, {
    tone: "bad",
    lead: "Route down — paused",
    rest: "the route can't be reached",
  });
});
