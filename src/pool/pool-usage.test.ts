import assert from "node:assert/strict";
import { test } from "node:test";
import { callerHeader, type UsageSlice, type UsageSummary } from "../../apps/pool/contract.ts";
import { backendUserName } from "./backend-users.ts";
import { HomeClient, poolGroupPrefix } from "./control.ts";
import type { Json } from "./json.ts";
import { LimitHistory, type UsageStorage } from "./limit-history.ts";
import { PoolUsage, summaryPath } from "./pool-usage.ts";
import { fixtureAllowances } from "./allowances/test/seed-fixture.ts";
import { signPoolToken } from "./token.ts";
import { QuotaCollection } from "./quota-collection.ts";

const signingKey = "ab".repeat(32);
const owner = "owner-a",
  a = "member-a",
  b = "member-b",
  idle = "member-idle";
const claims = { pool: "pool-a", owner, organization: "org-a" };
const now = new Date("2026-10-24T12:00:00Z");
class Memory implements UsageStorage {
  values = new Map<string, unknown>();
  async get<T>(key: string) {
    return structuredClone(this.values.get(key)) as T | undefined;
  }
  async put(key: string, value: unknown) {
    this.values.set(key, structuredClone(value));
  }
  async delete(key: string) {
    this.values.delete(key);
  }
}

async function fixture(
  permissions?: (
    pool: string,
    user: string,
  ) => Promise<{ canUse: boolean; canManage: boolean } | undefined>,
  audience = [owner, a, b, idle],
) {
  const storage = new Memory();
  const calls: string[] = [],
    audienceCalls: string[] = [];
  const specs = [
    [owner, "pool-a", 23, "model-x", 1],
    [a, "pool-a", 23, "model-x", 2],
    [b, "pool-a", 23, "model-x", 4],
    [a, "pool-a", 23, "model-y", 8],
    [b, "pool-a", 23, "model-y", 16],
    [a, "pool-a", 24, "model-x", 32],
    [b, "pool-a", 24, "model-x", 64],
    [a, "pool-b", 24, "model-x", 128],
  ] as const;
  const records: Json[] = await Promise.all(
    specs.map(async ([person, pool, day, model, n], index) => ({
      id: `record-${index}`,
      timestamp: `2026-10-${day}T01:00:00Z`,
      provider: "fixture",
      model,
      client: { username: await backendUserName(person, pool) },
      credential: { credential_id: pool },
      tokens: {
        input_tokens: 10 * n,
        cache_read_tokens: 2 * n,
        cache_creation_tokens: n,
        output_tokens: 3 * n,
        total_tokens: 13 * n,
      },
      billing: { amount: n / 128 },
    })),
  );
  const users = await Promise.all(
    [a, b, idle].map(async (person, index) => ({
      id: index + 1,
      username: await backendUserName(person, "pool-a"),
      limit_7d_credits: [5, 9, null][index],
    })),
  );
  users.push({ id: 4, username: await backendUserName(a, "pool-b"), limit_7d_credits: null });
  const client = new HomeClient(async (path) => {
    const url = new URL(path, "https://home.example.test");
    const route = url.pathname.slice("/v8/management".length);
    calls.push(route);
    if (route === "/channel-groups")
      return Response.json({
        channel_groups: ["pool-a", "pool-b"].map((pool, index) => ({
          id: index + 1,
          channel_name: `${poolGroupPrefix}${pool}`,
        })),
      });
    if (route === "/channel-group-details")
      return Response.json({
        channel_group_details: ["pool-a", "pool-b"].map((pool, index) => ({
          id: index + 1,
          channel_group_id: index + 1,
          auth_id: pool,
        })),
      });
    if (route === "/capabilities") return Response.json({ capabilities: {} });
    if (route === "/usage/records") {
      const items = records.filter(
        (row) =>
          Date.parse(String(row.timestamp)) >= Date.parse(url.searchParams.get("from")!) &&
          Date.parse(String(row.timestamp)) < Date.parse(url.searchParams.get("to")!),
      );
      return Response.json({ items, total: items.length });
    }
    if (route === "/users") return Response.json({ users });
    if (/^\/users\/[12]\/period-limits$/.test(route)) {
      const first = route.includes("/1/");
      return Response.json({
        timezone: "UTC",
        windows: [
          {
            id: "7d",
            enabled: true,
            limit: first ? 5 : 9,
            used: first ? 1 : 2,
            remaining: first ? 4 : 7,
            mode: "calendar",
            week_reset_day: 1,
            week_reset_hour: 0,
            reset_at: "2026-10-26T00:00:00Z",
          },
        ],
      });
    }
    throw new Error(`Unexpected Home read: ${path}`);
  });
  await new LimitHistory(storage, () => now).sample("pool-a", [
    {
      id: "credential-a",
      provider: "fixture",
      state: "active",
      observedAt: now.toISOString(),
      windows: [
        {
          id: "weekly",
          label: "Weekly",
          remainingRatio: 0.5,
          resetAt: null,
          windowSeconds: 604800,
          observedAt: now.toISOString(),
        },
      ],
    },
  ]);
  const usage = new PoolUsage({
    storage,
    allowances: fixtureAllowances(storage, () => now.getTime()),
    client,
    signingKey,
    now: () => now,
    permissions,
    audience: async (pool) => {
      audienceCalls.push(pool);
      return pool === "pool-a" ? audience : [a];
    },
  });
  const token = await signPoolToken(signingKey, claims);
  async function request(caller: string | null = a, query = "", init: RequestInit = {}) {
    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (caller !== null) headers.set(callerHeader, caller);
    new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    return usage.handle(
      new Request(`https://pool.example.test${summaryPath}${query}`, { ...init, headers }),
    );
  }
  async function summary(caller: string, query = ""): Promise<UsageSummary> {
    const response = await request(caller, query);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  return { usage, calls, audienceCalls, request, summary };
}

const slice = (n: number, requests: number): UsageSlice => ({
  requests,
  tokens: { input: 7 * n, cacheRead: 2 * n, cacheWrite: n, output: 3 * n, total: 13 * n },
  // This fixture has Home credit charges but no official USD price reader.
  cost: 0,
  unpriced: requests,
});
function own(result: UsageSummary, x: number, y: number) {
  assert.equal(result.scope, "you");
  assert.deepEqual(result.total, slice(x + y, 3));
  const model = (name: string, n: number, requests: number) => ({
    provider: "fixture",
    model: name,
    ...slice(n, requests),
  });
  assert.deepEqual(result.models, [model("model-x", x, 2), model("model-y", y, 1)]);
  const firstX = x / 17,
    lastX = x - firstX;
  assert.deepEqual(result.days, [
    {
      day: "2026-10-23",
      ...slice(firstX + y, 2),
      models: [model("model-x", firstX, 1), model("model-y", y, 1)],
    },
    { day: "2026-10-24", ...slice(lastX, 1), models: [model("model-x", lastX, 1)] },
  ]);
  assert.equal(Object.hasOwn(result, "members"), false);
  assert.equal(Object.hasOwn(result, "accountsNeeded"), false);
  assert.equal(result.from, "2026-09-25T00:00:00.000Z");
  assert.equal(result.to, "2026-10-25T00:00:00.000Z");
}

test("summary requires a valid pool token and caller, GET and 1 to 30 days", async () => {
  const f = await fixture();
  for (const authorization of [
    "",
    "Bearer invalid",
    `Bearer ${await signPoolToken("cd".repeat(32), claims)}`,
  ]) {
    assert.equal((await f.request(a, "", { headers: { authorization } })).status, 401);
  }
  assert.equal((await f.request(null)).status, 403);
  for (const method of ["POST", "PUT", "DELETE", "HEAD"])
    assert.equal((await f.request(a, "", { method })).status, 404);
  for (const days of ["", "0", "31", "-1", "1.5", "01", "NaN", "Infinity", "1e1", " 2"]) {
    assert.equal((await f.request(a, `?days=${encodeURIComponent(days)}`)).status, 400, days);
  }
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.audienceCalls, []);
  assert.equal((await f.request(a, "?days=1")).status, 200);
  assert.equal((await f.request(a, "?days=30")).status, 200);
});

test("interleaved members on the same models and days see only their own usage and cap", async () => {
  const f = await fixture();
  const first = await f.summary(a),
    second = await f.summary(b);
  own(first, 34, 8);
  own(second, 68, 16);
  assert.deepEqual(first.cap, {
    weekly: 5,
    used: 1,
    remaining: 4,
    resetAt: "2026-10-26T00:00:00Z",
  });
  assert.deepEqual(second.cap, {
    weekly: 9,
    used: 2,
    remaining: 7,
    resetAt: "2026-10-26T00:00:00Z",
  });
  assert.deepEqual(f.audienceCalls, []);
  const empty = await f.summary(idle);
  assert.deepEqual(empty.total, slice(0, 0));
  assert.deepEqual(empty.models, []);
  assert.deepEqual(empty.days, []);
  assert.equal(empty.cap, null);
});

test("native managers see pool totals with their own cap, and demotion immediately restores personal filtering", async () => {
  let canUse = true,
    canManage = true;
  const f = await fixture(async () => ({ canUse, canManage }));
  const manager = await f.summary(a);
  assert.equal(manager.scope, "pool");
  assert.deepEqual(manager.total, slice(127, 7));
  assert.equal(manager.cap?.weekly, 5);
  assert.equal(manager.members?.find((person) => person.member === a)?.cap?.weekly, 5);
  assert.equal(Object.hasOwn(manager, "accountsNeeded"), false);
  canManage = false;
  own(await f.summary(a), 34, 8);
  canUse = false;
  assert.equal((await f.request(a)).status, 403);
  assert.equal((await f.request(owner)).status, 403);
});

test("a manager beyond the member-detail limit keeps their own cap", async () => {
  const audience = [...Array.from({ length: 500 }, (_, index) => `person-${index}`), a];
  const f = await fixture(async () => ({ canUse: true, canManage: true }), audience);
  const result = await f.summary(a);
  assert.equal(result.scope, "pool");
  assert.deepEqual(result.cap, {
    weekly: 5,
    used: 1,
    remaining: 4,
    resetAt: "2026-10-26T00:00:00Z",
  });
  assert.equal(
    result.members?.some((member) => member.member === a),
    false,
  );
});

test("owning pool B cannot elevate membership on A or include B's records; queries cannot choose owner scope", async () => {
  const f = await fixture();
  // v1 trusts the host-supplied caller header; caller-id spoofing is outside this boundary.
  for (const query of [
    "",
    "?scope=pool",
    `?owner=${owner}&caller=${owner}&user=${owner}&pool=pool-b&members=${b}&accountsNeeded=true&cap=9`,
  ]) {
    own(await f.summary(a, query), 34, 8);
  }
  const token = await signPoolToken(signingKey, {
    pool: "pool-b",
    owner: a,
    organization: "org-b",
  });
  const response = await f.request(a, "", { headers: { authorization: `Bearer ${token}` } });
  const ownPool = (await response.json()) as UsageSummary;
  assert.equal(response.status, 200);
  assert.equal(ownPool.scope, "pool");
  assert.deepEqual(ownPool.total, slice(128, 1));
  assert.deepEqual(
    ownPool.members!.map((row) => row.member),
    [a],
  );
});

test("owner sees every audience member including zero usage and each cap, without legacy sizing advice", async () => {
  const f = await fixture(),
    result = await f.summary(owner);
  assert.equal(result.scope, "pool");
  assert.equal(result.cap, null);
  assert.deepEqual(result.total, slice(127, 7));
  assert.deepEqual(result.models, [
    { provider: "fixture", model: "model-x", ...slice(103, 5) },
    { provider: "fixture", model: "model-y", ...slice(24, 2) },
  ]);
  assert.deepEqual(
    result.days.map(({ models: _models, ...day }) => day),
    [
      { day: "2026-10-23", ...slice(31, 5) },
      { day: "2026-10-24", ...slice(96, 2) },
    ],
  );
  assert.deepEqual(
    result.members!.map((row) => row.member),
    [owner, a, b, idle],
  );
  for (const [person, n, requests, weekly] of [
    [owner, 1, 1, null],
    [a, 42, 3, 5],
    [b, 84, 3, 9],
    [idle, 0, 0, null],
  ] as const) {
    const row = result.members!.find((row) => row.member === person)!;
    const { member: _member, cap, models, days, ...amount } = row;
    assert.deepEqual(amount, slice(n, requests));
    assert.equal(cap?.weekly ?? null, weekly);
    const own = person === owner ? null : await f.summary(person);
    assert.deepEqual(
      models,
      person === owner ? [{ provider: "fixture", model: "model-x", ...slice(1, 1) }] : own!.models,
    );
    assert.deepEqual(
      days,
      person === owner ? [{ day: "2026-10-23", ...slice(1, 1), models }] : own!.days,
    );
  }
  assert.equal(Object.hasOwn(result, "accountsNeeded"), false);
  assert.deepEqual(f.audienceCalls, ["pool-a"]);
});

test("alarm samples Home collection status and each detailed window's observation", async () => {
  const storage = new Memory();
  let clock = now;
  let reading: Json = {};
  const client = new HomeClient(
    async (path) => {
      const route = new URL(path, "https://home.example.test").pathname.slice(
        "/v8/management".length,
      );
      if (route === "/channel-groups")
        return Response.json({
          channel_groups: [{ id: 1, channel_name: `${poolGroupPrefix}pool-a` }],
        });
      if (route === "/channel-group-details")
        return Response.json({
          channel_group_details: [{ id: 1, channel_group_id: 1, auth_id: "a" }],
        });
      if (route === "/capabilities") return Response.json({});
      if (route === "/usage/records") return Response.json({ items: [], total: 0 });
      if (route === "/credentials")
        return Response.json({ files: [{ id: "a", provider: "kimi" }] });
      if (route === "/quota/credentials/a")
        return Response.json({ credential: reading, windows: reading.primary_windows });
      throw new Error(path);
    },
    () => clock.getTime(),
  );
  const usage = new PoolUsage({
    storage,
    allowances: fixtureAllowances(storage, () => clock.getTime()),
    client,
    signingKey,
    audience: async () => [],
    now: () => clock,
  });
  const raw = (at: Date): Json => ({
    credential_id: "a",
    observed_at: at.toISOString(),
    freshness: "fresh",
    collection_status: "success",
    primary_windows: [
      {
        id: "weekly",
        status: "healthy",
        remaining_ratio: 0.9,
        window_seconds: 604800,
        observed_at: at.toISOString(),
      },
    ],
  });
  const history = new LimitHistory(storage);
  for (const fault of ["failed", "stale", "old-window", "unknown-window"]) {
    reading = raw(clock);
    if (fault === "failed") reading.collection_status = "failed";
    if (fault === "stale") reading.freshness = "stale";
    const windows = reading.primary_windows as Json[];
    if (fault === "old-window")
      windows[0]!.observed_at = new Date(clock.getTime() - 31 * 60000).toISOString();
    if (fault === "unknown-window") windows[0]!.status = "unknown";
    await usage.observe();
    assert.deepEqual(await history.advice("pool-a", clock), []);
    clock = new Date(clock.getTime() + 300000);
  }
  reading = raw(clock);
  await usage.observe();
  assert.equal((await history.advice("pool-a", clock))[0]!.hoursRead, 0);
  clock = new Date(clock.getTime() + 300000);
  await usage.observe();
  assert.equal((await history.advice("pool-a", clock))[0]!.hoursRead, 0);
  reading = raw(clock);
  // This fixture replaces the detail at the same clock instant as the previous read.
  client.dropQuotaDetail("a");
  await usage.observe();
  assert.equal((await history.advice("pool-a", clock))[0]!.hoursRead, 1 / 12);
});

test("the alarm forces an idle account's collection so later samples include its refill", async () => {
  const storage = new Memory();
  let clock = now,
    collects = 0;
  let reading: Json = {
    credential_id: "a",
    observed_at: new Date(now.getTime() - 3_600_000).toISOString(),
    freshness: "stale",
    collection_status: "success",
    primary_windows: [],
  };
  const client = new HomeClient(
    async (path) => {
      const route = new URL(path, "https://home.example.test").pathname.slice(
        "/v8/management".length,
      );
      if (route === "/channel-groups")
        return Response.json({
          channel_groups: [{ id: 1, channel_name: `${poolGroupPrefix}pool-a` }],
        });
      if (route === "/channel-group-details")
        return Response.json({
          channel_group_details: [{ id: 1, channel_group_id: 1, auth_id: "a" }],
        });
      if (route === "/capabilities") return Response.json({});
      if (route === "/usage/records") return Response.json({ items: [], total: 0 });
      if (route === "/credentials")
        return Response.json({ files: [{ id: "a", provider: "codex" }] });
      if (route === "/quota/credentials/a")
        return Response.json({ credential: reading, windows: reading.primary_windows });
      if (route === "/quota/collect") {
        collects++;
        reading = {
          ...reading,
          observed_at: clock.toISOString(),
          freshness: "fresh",
          collection_status: "success",
          last_attempt_at: clock.toISOString(),
          primary_windows: [
            {
              id: "week",
              status: "healthy",
              remaining_ratio: 1,
              window_seconds: 604800,
              observed_at: clock.toISOString(),
            },
          ],
        };
        return Response.json({ accepted: 1, running: true }, { status: 202 });
      }
      throw new Error(path);
    },
    () => clock.getTime(),
  );
  const collection = new QuotaCollection(storage, client, { now: () => clock.getTime() });
  const usage = new PoolUsage({
    storage,
    allowances: fixtureAllowances(storage, () => clock.getTime()),
    client,
    signingKey,
    audience: async () => [],
    now: () => clock,
    collection,
  });
  const history = new LimitHistory(storage);
  await usage.observe();
  assert.equal(collects, 1);
  assert.deepEqual(await history.advice("pool-a", clock), []);
  clock = new Date(clock.getTime() + 300_000);
  await usage.observe();
  assert.equal(collects, 1);
  assert.equal((await history.advice("pool-a", clock))[0]!.accounts, 1);
});

test("alarm never collects connector credentials or explicitly unlimited model accounts", async () => {
  const storage = new Memory(),
    collected: string[] = [];
  const readings = [
    {
      credential_id: "google",
      observed_at: "2020-01-01T00:00:00Z",
      freshness: "stale",
      primary_windows: [],
    },
    {
      credential_id: "unlimited",
      observed_at: "2020-01-01T00:00:00Z",
      freshness: "stale",
      primary_windows: [{ is_unlimited: true }],
    },
  ];
  const client = new HomeClient(async (path, init) => {
    const route = new URL(path, "https://home.example.test").pathname.slice(
      "/v8/management".length,
    );
    if (route === "/channel-groups")
      return Response.json({
        channel_groups: [{ id: 1, channel_name: `${poolGroupPrefix}pool-a` }],
      });
    if (route === "/channel-group-details")
      return Response.json({
        channel_group_details: readings.map((r, i) => ({
          id: i + 1,
          channel_group_id: 1,
          auth_id: r.credential_id,
        })),
      });
    if (route === "/capabilities") return Response.json({});
    if (route === "/usage/records") return Response.json({ items: [], total: 0 });
    if (route === "/credentials")
      return Response.json({
        files: [
          { id: "google", provider: "google" },
          { id: "unlimited", provider: "codex" },
        ],
      });
    if (route.startsWith("/quota/credentials/")) {
      const id = route.slice("/quota/credentials/".length);
      const reading = readings.find((reading) => reading.credential_id === id);
      return reading
        ? Response.json({ credential: reading, windows: reading.primary_windows })
        : new Response(null, { status: 404 });
    }
    if (route === "/quota/collect") {
      collected.push(String(init?.body));
      return Response.json({ accepted: 1 });
    }
    throw new Error(path);
  });
  const collection = new QuotaCollection(storage, client, { now: () => now.getTime() });
  await new PoolUsage({
    storage,
    allowances: fixtureAllowances(storage, () => now.getTime()),
    client,
    signingKey,
    audience: async () => [],
    now: () => now,
    collection,
  }).observe();
  assert.deepEqual(collected, []);
});

test("the alarm shares detailed quota reads across pools and stale accounts leave gaps", async () => {
  const { CapacityHistory } = await import("./capacity/history.ts");
  const storage = new Memory();
  let clock = new Date("2026-11-13T12:00:00Z"),
    stale = false,
    rejected = false;
  const calls: string[] = [];
  const client = new HomeClient(
    async (path) => {
      const route = new URL(path, "https://home.example.test").pathname.slice(
        "/v8/management".length,
      );
      calls.push(route);
      if (route === "/channel-groups")
        return Response.json({
          channel_groups: ["pool-a", "pool-b"].map((pool, index) => ({
            id: index + 1,
            channel_name: `${poolGroupPrefix}${pool}`,
          })),
        });
      if (route === "/channel-group-details")
        return Response.json({
          channel_group_details: [1, 2].flatMap((group) =>
            ["a", "b", "app-key"].map((id, index) => ({
              id: (group - 1) * 3 + index + 1,
              channel_group_id: group,
              auth_id: id,
            })),
          ),
        });
      if (route === "/capabilities") return Response.json({});
      if (route === "/usage/records") return Response.json({ items: [], total: 0 });
      if (route === "/credentials")
        return Response.json({
          files: ["a", "b", "app-key"].map((id) => ({
            id,
            provider: id === "app-key" ? "typesafe" : "claude",
          })),
        });
      if (route.startsWith("/quota/credentials/")) {
        const id = route.slice("/quota/credentials/".length);
        if (id === "app-key") return new Response(null, { status: 404 });
        const reading = {
          credential_id: id,
          plan: { name: "Max 5x" },
          freshness: stale && id === "b" ? "stale" : "fresh",
          collection_status: "success",
          ...(rejected && id === "b" ? { error: { code: "UPSTREAM_AUTH_REJECTED" } } : {}),
          observed_at: clock.toISOString(),
          primary_windows: [
            {
              id: "claude-five-hour",
              scope: "account",
              status: "healthy",
              unit: "percentage",
              limit: 100,
              remaining: 40,
              remaining_ratio: 0.4,
              window_seconds: 18_000,
              observed_at: clock.toISOString(),
            },
          ],
        };
        return Response.json({ credential: reading, windows: reading.primary_windows });
      }
      throw new Error(path);
    },
    () => clock.getTime(),
  );
  const usage = new PoolUsage({
    storage,
    allowances: fixtureAllowances(storage, () => clock.getTime()),
    client,
    signingKey,
    audience: async () => [],
    now: () => clock,
  });
  await usage.observe();
  const points = await new CapacityHistory(storage).read("pool-a");
  assert.equal(points.length, 1);
  assert.deepEqual(await new CapacityHistory(storage).read("pool-b"), points);
  assert.equal(points[0]!.last.remaining, 4);
  assert.equal(points[0]!.last.full, 10);
  assert.equal(points[0]!.last.accountCount, 2);
  const demand = await new CapacityHistory(storage).demandData("pool-a");
  assert.deepEqual(demand.unclassifiedProviders, []);
  assert.equal(calls.filter((route) => route === "/quota/credentials").length, 0);
  assert.deepEqual(calls.filter((route) => route.startsWith("/quota/credentials/")).sort(), [
    "/quota/credentials/a",
    "/quota/credentials/app-key",
    "/quota/credentials/b",
  ]);
  clock = new Date(clock.getTime() + 3_600_000);
  stale = true;
  await usage.observe();
  assert.equal((await new CapacityHistory(storage).read("pool-a")).length, 1);
  // A reading Home calls stale says nothing about whether the account can serve.
  const states = (await new CapacityHistory(storage).demandData("pool-a")).accountStates;
  assert.ok(states.length === 2 && states.every((state) => state.usable));
  // A read the provider refused for its credentials does: that account isn't serving.
  clock = new Date(clock.getTime() + 300_000);
  rejected = true;
  await usage.observe();
  const refused = (await new CapacityHistory(storage).demandData("pool-a")).accountStates;
  assert.deepEqual(refused.map((state) => state.usable).sort(), [false, true]);
});

test("capacity history requires management rather than model-use authority and leaves absent readings empty", async () => {
  const f = await fixture(async (_pool, user) => ({
    canUse: user !== idle && user !== b,
    canManage: user === b,
  }));
  const token = await signPoolToken(signingKey, claims);
  const read = (user: string | null, authorization = token, days = "7") =>
    f.usage.handle(
      new Request(`https://pool.example.test/pool/v1/usage/capacity?days=${days}`, {
        headers: {
          authorization: `Bearer ${authorization}`,
          ...(user === null ? {} : { [callerHeader]: user }),
        },
      }),
    );
  assert.equal((await read(b, "invalid")).status, 401);
  assert.equal((await read(null)).status, 403);
  assert.equal((await read(owner)).status, 403);
  assert.equal((await read(idle)).status, 403);
  assert.equal((await read(b, token, "401")).status, 400);
  assert.equal((await read(b, token, "400")).status, 200);
  const response = await read(b);
  assert.equal(response.status, 200);
  const { allowanceCatalog, ...history } = await response.json();
  assert.ok(Array.isArray(allowanceCatalog.entries));
  assert.deepEqual(history, {
    from: now.getTime() - 7 * 86_400_000,
    to: now.getTime(),
    points: [],
    readAt: null,
    trackingSince: null,
    completedWeeks: 0,
    forecasts: [],
    refillEvents: [],
    estimate: {
      status: "learning",
      reason: "Forecasts start after two completed weeks; account advice after four.",
    },
  });
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.audienceCalls, []);
});

test("capacity uses the overview's shared end time and refuses stale or future snapshots", async () => {
  const f = await fixture(async (_pool, user) => ({ canUse: true, canManage: user === b }));
  const token = await signPoolToken(signingKey, claims);
  const read = (to: string) =>
    f.usage.handle(
      new Request(
        `https://pool.example.test/pool/v1/usage/capacity?days=7&to=${encodeURIComponent(to)}`,
        { headers: { authorization: `Bearer ${token}`, [callerHeader]: b } },
      ),
    );
  for (const to of ["NaN", "", String(now.getTime() + 1), String(now.getTime() - 5 * 60_000 - 1)])
    assert.equal((await read(to)).status, 400);
  const to = now.getTime() - 10_000;
  const response = await read(String(to));
  assert.equal(response.status, 200);
  const result = (await response.json()) as { from: number; to: number; forecasts: unknown[] };
  assert.equal(result.to, to);
  assert.equal(result.from, Math.floor((to - 7 * 86_400_000) / 3_600_000) * 3_600_000);
  assert.deepEqual(result.forecasts, []);
});
