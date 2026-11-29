import assert from "node:assert/strict";
import { test } from "node:test";
import { HomeClient } from "./control.ts";
import {
  hasUsageLimits,
  needsQuotaCollection,
  QuotaCollection,
  quotaCollectInterval,
} from "./quota-collection.ts";
import type { Json } from "./json.ts";

class Storage {
  readonly values = new Map<string, unknown>();
  async get<T>(key: string) {
    return this.values.get(key) as T | undefined;
  }
  async put(key: string, value: unknown) {
    this.values.set(key, value);
  }
}
function fixture() {
  let now = Date.parse("2030-01-01T00:00:00Z"),
    posts = 0;
  let value: Json = {
    credential: { credential_id: "a" },
    collection: { status: "idle", freshness: "never" },
  };
  let onCollect = () => {};
  const client = new HomeClient(async (path, init) => {
    if (path.endsWith("/quota/collect")) {
      posts++;
      assert.deepEqual(JSON.parse(String(init?.body)), { credential_ids: ["a"] });
      onCollect();
      return Response.json({ accepted: 1, running: true }, { status: 202 });
    }
    if (path.endsWith("/quota/credentials/b"))
      return Response.json({
        credential: { credential_id: "b" },
        collection: {
          status: "success",
          freshness: "fresh",
          observed_at: new Date(now).toISOString(),
        },
      });
    assert.ok(path.endsWith("/quota/credentials/a"));
    return Response.json(value);
  });
  const storage = new Storage();
  const options = { now: () => now };
  const fresh = () => {
    value = {
      ...value,
      collection: {
        status: "success",
        freshness: "fresh",
        observed_at: new Date(now).toISOString(),
        last_attempt_at: new Date(now).toISOString(),
      },
    };
  };
  return {
    client,
    storage,
    options,
    fresh,
    set: (reading: Json) => {
      value = reading;
    },
    onCollect: (work: () => void) => {
      onCollect = work;
    },
    posts: () => posts,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("fresh observations need no collect, while stale checks share a persisted thirty-minute cap", async () => {
  const f = fixture();
  f.fresh();
  const collector = new QuotaCollection(f.storage, f.client, f.options);
  await collector.read("a");
  assert.equal(f.posts(), 0);
  f.advance(quotaCollectInterval);
  await Promise.all([collector.read("a", undefined, false), collector.read("a", undefined, false)]);
  assert.equal(f.posts(), 1);
  const restarted = new QuotaCollection(f.storage, f.client, f.options);
  await restarted.read("a", undefined, false);
  assert.equal(f.posts(), 1);
  f.advance(quotaCollectInterval);
  await restarted.read("a", undefined, false);
  assert.equal(f.posts(), 2);
});

test("a queued job cannot substitute its old successful observation for a completed check", async () => {
  const f = fixture();
  f.fresh();
  f.advance(quotaCollectInterval);
  let waits = 0;
  const stop = new Error("test boundary: collection has not completed");
  const collector = new QuotaCollection(f.storage, f.client, {
    ...f.options,
    wait: async () => {
      waits++;
      throw stop;
    },
  });
  await assert.rejects(collector.read("a"), (error) => error === stop);
  assert.equal(waits, 1);
  assert.equal(f.posts(), 1);
});

test("completion is awaited after Home first marks the job collecting", async () => {
  const f = fixture();
  f.onCollect(() =>
    f.set({
      credential: { credential_id: "a" },
      collection: { status: "collecting", freshness: "never" },
    }),
  );
  let waits = 0;
  const collector = new QuotaCollection(f.storage, f.client, {
    ...f.options,
    wait: async () => {
      waits++;
      f.fresh();
    },
  });
  const value = await collector.read("a");
  assert.equal((value!.collection as Json).status, "success");
  assert.equal(waits, 1);
  assert.equal(f.posts(), 1);
});

test("Home's recent failed attempt also rate-caps forced collects", async () => {
  const f = fixture();
  f.set({
    credential: { credential_id: "a" },
    collection: {
      status: "failed",
      freshness: "never",
      last_attempt_at: new Date(f.options.now()).toISOString(),
      error: { code: "UPSTREAM_AUTH_REJECTED" },
    },
  });
  const result = await new QuotaCollection(f.storage, f.client, f.options).read("a");
  assert.equal(f.posts(), 0);
  assert.equal(((result!.collection as Json).error as Json).code, "UPSTREAM_AUTH_REJECTED");
});

test("a health check joining the alarm's queued collection waits for completion", async () => {
  const f = fixture();
  let waits = 0;
  const collector = new QuotaCollection(f.storage, f.client, {
    ...f.options,
    wait: async () => {
      waits++;
      f.fresh();
    },
  });
  const background = collector.read("a", undefined, false);
  const check = collector.read("a");
  await background;
  const result = await check;
  assert.equal((result!.collection as Json).status, "success");
  assert.equal(f.posts(), 1);
  assert.equal(waits, 1);
});

test("automatic collection honors Home retryAt even beyond the thirty-minute cap", async () => {
  const f = fixture();
  const retryAt = f.options.now() + 2 * quotaCollectInterval;
  f.set({
    credential: { credential_id: "a" },
    collection: {
      status: "failed",
      freshness: "stale",
      last_attempt_at: new Date(f.options.now() - quotaCollectInterval).toISOString(),
      next_probe_at: new Date(retryAt).toISOString(),
      error: { code: "UPSTREAM_RATE_LIMITED" },
    },
  });
  const collector = new QuotaCollection(f.storage, f.client, f.options);
  await collector.read("a", undefined, false);
  f.advance(quotaCollectInterval);
  await collector.read("a", undefined, false);
  assert.equal(f.posts(), 0);
  f.advance(quotaCollectInterval);
  await collector.read("a", undefined, false);
  assert.equal(f.posts(), 1);
});

test("connectors and explicitly unlimited accounts have no automatic usage reporter", () => {
  assert.equal(hasUsageLimits({ provider: "google" }), false);
  assert.equal(hasUsageLimits({ provider: "slack" }), false);
  assert.equal(hasUsageLimits({ provider: "codex" }), true);
  for (const provider of ["typesafe", "vertex", "gemini-cli", "devin", "kimi-ai"])
    assert.equal(hasUsageLimits({ type: provider }), false, `${provider} has no quota collector`);
  assert.equal(
    hasUsageLimits({ provider: "codex" }, { primary_windows: [{ is_unlimited: true }] }),
    false,
  );
  assert.equal(
    hasUsageLimits(
      { provider: "codex" },
      { primary_windows: [{ is_unlimited: true }, { limit: 100 }] },
    ),
    true,
  );
});

test("a bounded wait leaves Home's collection queued and reads its completion on the next pass", async (t) => {
  const f = fixture(),
    budget = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 9_000);
    return budget.signal;
  });
  f.onCollect(() =>
    f.set({
      credential: { credential_id: "a" },
      collection: { status: "collecting", freshness: "never" },
    }),
  );
  const collector = new QuotaCollection(f.storage, f.client, {
    ...f.options,
    wait: async (_ms, signal) => {
      budget.abort(new DOMException("Collection wait ended", "TimeoutError"));
      signal.throwIfAborted();
    },
  });
  const pending = await collector.read("a");
  assert.equal((pending!.collection as Json).status, "collecting");
  assert.equal(f.posts(), 1);
  t.mock.restoreAll();
  f.advance(5 * 60_000);
  f.fresh();
  const completed = await collector.read("a");
  assert.equal((completed!.collection as Json).status, "success");
  assert.equal(f.posts(), 1, "waiting never cancels or queues a second Home collection");
});

test("the caller's own request deadline keeps the retained reading instead of failing", async () => {
  const f = fixture(),
    caller = new AbortController();
  f.onCollect(() =>
    f.set({
      credential: { credential_id: "a" },
      collection: { status: "collecting", freshness: "never" },
    }),
  );
  const collector = new QuotaCollection(f.storage, f.client, {
    ...f.options,
    wait: async (_ms, signal) => {
      caller.abort(new DOMException("Request deadline", "TimeoutError"));
      signal.throwIfAborted();
    },
  });
  const pending = await collector.read("a", caller.signal);
  assert.equal((pending!.collection as Json).status, "collecting");
  assert.equal(f.posts(), 1, "the queued Home collection is kept for the next pass");
});

test("a caller that disconnects still fails its read", async () => {
  const f = fixture(),
    caller = new AbortController();
  f.onCollect(() =>
    f.set({
      credential: { credential_id: "a" },
      collection: { status: "collecting", freshness: "never" },
    }),
  );
  const collector = new QuotaCollection(f.storage, f.client, {
    ...f.options,
    wait: async (_ms, signal) => {
      caller.abort(new DOMException("Client went away", "AbortError"));
      signal.throwIfAborted();
    },
  });
  await assert.rejects(collector.read("a", caller.signal));
});

test("a real storage error after the request deadline still fails the read", async () => {
  const f = fixture(),
    caller = new AbortController(),
    failure = new Error("storage unavailable");
  const storage = {
    get: async () => {
      caller.abort(new DOMException("Request deadline", "TimeoutError"));
      throw failure;
    },
    put: async () => {},
  };
  const collector = new QuotaCollection(storage, f.client, f.options);
  await assert.rejects(collector.read("a", caller.signal), failure);
  assert.equal(f.posts(), 0, "no Home collection was queued");
});

test("a request deadline that fires while a Home body is read keeps the retained reading", async () => {
  const caller = new AbortController();
  let reads = 0;
  const client = new HomeClient(async (path) => {
    if (path.endsWith("/quota/collect")) return Response.json({ accepted: 1 }, { status: 202 });
    reads++;
    if (reads === 1)
      return Response.json({
        credential: { credential_id: "a" },
        collection: { status: "idle", freshness: "never" },
      });
    // Headers arrive in time; the body is still streaming when the deadline fires.
    return new Response(
      new ReadableStream(
        {
          pull(controller) {
            caller.abort(new DOMException("Request deadline", "TimeoutError"));
            controller.error(caller.signal.reason);
          },
        },
        { highWaterMark: 0 },
      ),
    );
  });
  const collector = new QuotaCollection(new Storage(), client, {
    now: () => Date.parse("2030-01-01T00:00:00Z"),
  });
  const pending = await collector.read("a", caller.signal);
  assert.equal((pending!.collection as Json).status, "collecting");
});

test("a budget and a request deadline firing together keep the retained reading", async (t) => {
  const f = fixture(),
    budget = new AbortController(),
    caller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => budget.signal);
  f.onCollect(() =>
    f.set({
      credential: { credential_id: "a" },
      collection: { status: "collecting", freshness: "never" },
    }),
  );
  const collector = new QuotaCollection(f.storage, f.client, {
    ...f.options,
    wait: async (_ms, signal) => {
      budget.abort(new DOMException("Collection wait ended", "TimeoutError"));
      caller.abort(new DOMException("Request deadline", "TimeoutError"));
      signal.throwIfAborted();
    },
  });
  const pending = await collector.read("a", caller.signal);
  assert.equal((pending!.collection as Json).status, "collecting");
});

test("storage failures of any shape after the request deadline still fail the read", async () => {
  const deadline = () => new DOMException("Request deadline", "TimeoutError");
  const cases = [
    {
      name: "a synchronous get throw",
      get: (caller: AbortController) => {
        caller.abort(deadline());
        throw new Error("storage unavailable");
      },
      put: async () => {},
    },
    {
      name: "a primitive put rejection",
      get: async () => undefined,
      put: (caller: AbortController) => {
        caller.abort(deadline());
        return Promise.reject("storage unavailable");
      },
    },
  ];
  for (const entry of cases) {
    const f = fixture(),
      caller = new AbortController();
    const storage = {
      get: () => entry.get(caller) as never,
      put: () => entry.put(caller) as never,
    };
    const collector = new QuotaCollection(storage, f.client, f.options);
    await assert.rejects(
      collector.read("a", caller.signal),
      (error: unknown) => error !== undefined,
      entry.name,
    );
  }
});

test("an awaited collection yields to another account read", async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const collector = new QuotaCollection(f.storage, f.client, {
    ...f.options,
    wait: async () => {
      entered.resolve();
      await release.promise;
      f.fresh();
    },
  });
  const first = collector.read("a");
  await entered.promise;
  // A separate fresh account read must finish before the first collection is released.
  try {
    const second = await collector.read("b");
    assert.equal((second!.credential as Json).credential_id, "b");
  } finally {
    release.resolve();
  }
  assert.equal(((await first)!.collection as Json).status, "success");
  assert.equal(f.posts(), 1);
});

test("joining a queued collection keeps the original nine-second wait budget", async (t) => {
  const f = fixture();
  f.fresh();
  f.advance(quotaCollectInterval);
  const budgets: AbortController[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 9_000);
    const budget = new AbortController();
    budgets.push(budget);
    return budget.signal;
  });
  const collector = new QuotaCollection(f.storage, f.client, {
    ...f.options,
    wait: async (_ms, signal) => {
      assert.equal(budgets.length, 2, "joining must not allocate another wait budget");
      budgets[1]!.abort(new DOMException("Collection wait ended", "TimeoutError"));
      signal.throwIfAborted();
    },
  });
  const queued = collector.read("a", undefined, false);
  const observed = collector.read("a", undefined, true);
  await queued;
  const retained = await observed;
  assert.equal((retained!.collection as Json).status, "collecting");
  assert.equal(
    (retained!.collection as Json).observed_at,
    new Date(f.options.now() - quotaCollectInterval).toISOString(),
  );
  assert.equal(f.posts(), 1);
});

test("field diagnostics live in pool storage and survive loss of Home's handoff", async () => {
  const f = fixture();
  const field = {
    present: true,
    null: false,
    quantity_null: true,
    quantity_valid: false,
    five_hour: true,
  };
  const diagnostic = {
    provider: "claude",
    attempted_at: "2030-01-01T00:00:00Z",
    response_received: true,
    json_valid: true,
    five_hour: { ...field, token: "private-secret" },
    body: "private-secret",
  };
  const reading = {
    credential: { credential_id: "a", provider: "claude" },
    windows: [],
    collection: {
      status: "success",
      freshness: "fresh",
      observed_at: "2030-01-01T00:00:00Z",
      diagnostic,
    },
  };
  let source: Json = reading;
  let reads = 0;
  const client = new HomeClient(
    async (path, init) => {
      assert.ok(path.endsWith("/quota/credentials/a"));
      assert.notEqual(init?.method, "POST");
      reads++;
      return Response.json(source);
    },
    undefined,
    undefined,
    f.storage,
  );
  const first = await new QuotaCollection(f.storage, client, f.options).read("a");
  assert.ok(!JSON.stringify(first).includes("private-secret"));
  const saved = structuredClone([...f.storage.values.values()]);
  assert.equal(saved.length, 1);
  assert.ok(!JSON.stringify(saved).includes("private-secret"));
  source = { ...reading, collection: { ...reading.collection, diagnostic: null } };
  const restarted = await new QuotaCollection(f.storage, client, f.options).read("a");
  assert.deepEqual(restarted, first);
  assert.equal(reads, 2);
});

test("a window whose reset passed since it was read is read again once, never in a loop", () => {
  const now = Date.parse("2026-11-29T10:00:00Z");
  const iso = (at: number) => new Date(at).toISOString();
  const detail = (read: number, resetAt: number) => ({
    collection: { status: "success", freshness: "fresh", observed_at: iso(read) },
    windows: [
      { id: "weekly", window_seconds: 604_800, observed_at: iso(read), reset_at: iso(resetAt) },
    ],
  });
  // Read 10 minutes ago, before a reset 5 minutes ago: the reading shows the old window.
  assert.equal(needsQuotaCollection(detail(now - 10 * 60_000, now - 5 * 60_000), now), true);
  // Read again after it, still reporting the old reset time: no second early read.
  assert.equal(needsQuotaCollection(detail(now - 60_000, now - 5 * 60_000), now), false);
  assert.equal(needsQuotaCollection(detail(now - 10 * 60_000, now + 60 * 60_000), now), false);
});

test("a window that resets after its read is collected once through the cap, never in a loop", async () => {
  const f = fixture();
  const start = Date.parse("2030-01-01T00:00:00Z");
  const minute = 60_000;
  const iso = (at: number) => new Date(at).toISOString();
  const reading = (read: number, resetAt: number) => ({
    credential: { credential_id: "a" },
    collection: {
      status: "success",
      freshness: "fresh",
      observed_at: iso(read),
      last_attempt_at: iso(read),
    },
    windows: [
      { id: "five-hour", window_seconds: 18_000, observed_at: iso(read), reset_at: iso(resetAt) },
    ],
  });
  f.set(reading(start, start + 5 * minute));
  const collector = new QuotaCollection(f.storage, f.client, f.options);
  await collector.read("a", undefined, false);
  assert.equal(f.posts(), 0);
  // The window reset 5 minutes ago, 20 minutes before the 30-minute cap would open.
  f.advance(10 * minute);
  await collector.read("a", undefined, false);
  assert.equal(f.posts(), 1);
  // Home hasn't finished yet, then reports the old reset time again: no second early read.
  f.advance(5 * minute);
  await collector.read("a", undefined, false);
  f.set(reading(start + 16 * minute, start + 5 * minute));
  f.advance(5 * minute);
  await collector.read("a", undefined, false);
  assert.equal(f.posts(), 1);
});

test("only a 5-hour or weekly window's reset opens the cap, so a short window can't read every tick", () => {
  const now = Date.parse("2026-11-29T10:00:00Z");
  const iso = (at: number) => new Date(at).toISOString();
  const read = now - 6 * 60_000;
  const detail = (seconds: number) => ({
    collection: {
      status: "success",
      freshness: "fresh",
      observed_at: iso(read),
      last_attempt_at: iso(read),
    },
    windows: [{ id: "w", window_seconds: seconds, reset_at: iso(now - 60_000) }],
  });
  assert.equal(needsQuotaCollection(detail(18_000), now), true);
  assert.equal(needsQuotaCollection(detail(604_800), now), true);
  // A minute-long window resets after every read; it waits for the 30-minute age like any other.
  assert.equal(needsQuotaCollection(detail(60), now), false);
});
