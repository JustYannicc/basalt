import assert from "node:assert/strict";
import { test } from "node:test";
import { PoolControl, type ControlStorage } from "./attribution.ts";
import { accountsView, HomeClient, PoolHome } from "./control.ts";
import { PoolViewSnapshots, type HomeViewData } from "./view-snapshot.ts";
import { signPoolToken } from "./token.ts";
import type { PoolView } from "../../apps/pool/contract.ts";

class MemoryStorage implements ControlStorage {
  values = new Map<string, unknown>();
  writes: string[] = [];
  async get<T>(key: string) {
    return structuredClone(this.values.get(key)) as T | undefined;
  }
  async put(key: string, value: unknown) {
    this.writes.push(JSON.stringify({ key, value }));
    this.values.set(key, structuredClone(value));
  }
  async getAlarm() {
    return null;
  }
  async setAlarm() {}
}
function gate<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const observed = "2026-11-01T10:00:00.000Z";
function data(label = "Old"): HomeViewData {
  return {
    accounts: [
      {
        id: "a",
        provider: "codex",
        label,
        plan: null,
        state: "active",
        message: null,
        windows: [],
        observedAt: observed,
        freshness: "fresh",
        readingFailed: false,
        collection: { status: null, errorCode: null, lastAttemptAt: null },
        nextReadAt: null,
        earliestResetAt: null,
        bankedResets: null,
      },
    ],
    readAt: { membership: observed, credentials: observed, quota: observed },
  };
}

test("retained quota freshness follows the original reading deadline, not cache provenance", async () => {
  const expires = "2026-11-01T10:30:00.000Z";
  const account = accountsView(
    [{ id: "a", provider: "codex" }],
    [
      {
        credential: { credential_id: "a" },
        collection: {
          freshness: "fresh",
          status: "success",
          observed_at: observed,
          expires_at: expires,
        },
        windows: [
          {
            id: "codex-1-week",
            scope: "account",
            window_seconds: 604800,
            observed_at: observed,
            expires_at: expires,
            remaining_ratio: 0.8,
          },
        ],
      },
    ],
    new Set(["a"]),
  )[0]!;
  for (const [at, expected] of [
    ["2026-11-01T10:05:00.000Z", "fresh"],
    [expires, "stale"],
    ["2026-11-01T11:00:00.000Z", "stale"],
  ] as const) {
    const cache = new PoolViewSnapshots(new MemoryStorage(), () => {});
    await cache.view("pool-a", false, async () => ({ ...data(), accounts: [account] }));
    const home = new PoolHome(
      new HomeClient(async () => {
        throw Error("held Home");
      }),
      "pool-a",
    );
    const result = await home.view(false, cache, false, () => new Date(at));
    assert.equal(result.reading?.source, "snapshot");
    assert.equal(result.accounts[0]!.freshness, expected);
    assert.equal(result.accounts[0]!.observedAt, observed);
  }
});

test("snapshot miss waits for the complete view and persists it across restarts", async () => {
  const storage = new MemoryStorage();
  const first = new PoolViewSnapshots(storage, () => {});
  const result = await first.view("pool-a", false, async () => data());
  assert.equal(result.source, "live");
  const next = gate<HomeViewData>();
  const started = gate<void>();
  const restored = new PoolViewSnapshots(storage, () => {});
  const snapshot = await restored.view("pool-a", false, () => {
    started.resolve();
    return next.promise;
  });
  await started.promise;
  assert.equal(snapshot.source, "snapshot");
  assert.equal(snapshot.data.accounts[0]!.label, "Old");
  assert.deepEqual(snapshot.data.readAt, result.data.readAt);
  next.resolve(data("New"));
  const fresh = await restored.view("pool-a", true, async () => {
    return data("Current");
  });
  assert.equal(fresh.source, "live");
  assert.equal(fresh.data.accounts[0]!.label, "Current");
});

test("a large complete Home result persists without exceeding the storage value limit", async () => {
  class LimitedStorage extends MemoryStorage {
    override async put(key: string, value: unknown) {
      assert.ok(Buffer.byteLength(JSON.stringify(value)) < 128 * 1024);
      await super.put(key, value);
    }
  }
  const storage = new LimitedStorage();
  const large = data("Pool account");
  large.accounts[0] = { ...large.accounts[0]!, label: "界".repeat(100_000) };
  await new PoolViewSnapshots(storage, () => {}).view("pool-a", false, async () => large);
  const restored = new PoolViewSnapshots(storage, () => {});
  const result = await restored.view("pool-a", false, async () => large);
  assert.equal(result.source, "snapshot");
  assert.deepEqual(result.data, large);
});

test("snapshot requests coalesce while a fresh follow-up starts after its baseline", async () => {
  const cache = new PoolViewSnapshots(new MemoryStorage(), () => {});
  await cache.view("a", false, async () => data());
  const pending = gate<HomeViewData>();
  const started = gate<void>();
  let reads = 0;
  const read = () => {
    reads++;
    started.resolve();
    return pending.promise;
  };
  const results = await Promise.all(Array.from({ length: 8 }, () => cache.view("a", false, read)));
  assert.ok(results.every((value) => value.source === "snapshot"));
  await started.promise;
  const fresh = cache.view("a", true, read);
  pending.resolve(data("New"));
  assert.equal((await fresh).data.accounts[0]!.label, "New");
  assert.equal(reads, 2);
});

test("an explicit fresh read never reuses a completed abandoned revalidation", async () => {
  const jobs: Promise<void>[] = [];
  const cache = new PoolViewSnapshots(new MemoryStorage(), (work) => jobs.push(work));
  await cache.view("a", false, async () => data());
  await cache.view("a", false, async () => data("Already old"));
  await Promise.all(jobs);
  let reads = 0;
  const fresh = await cache.view("a", true, async () => {
    reads++;
    return data("Current");
  });
  assert.equal(reads, 1);
  assert.equal(fresh.source, "live");
  assert.equal(fresh.data.accounts[0]!.label, "Current");
});

test("failed revalidation preserves the snapshot and reports stale rather than success", async () => {
  const cache = new PoolViewSnapshots(new MemoryStorage(), () => {});
  await cache.view("a", false, async () => data());
  const pending = gate<HomeViewData>();
  await cache.view("a", false, () => pending.promise);
  const fresh = cache.view("a", true, async () => {
    throw Error("Home still unavailable");
  });
  pending.reject(Error("Home unavailable"));
  const result = await fresh;
  assert.equal(result.source, "snapshot");
  assert.equal(result.revalidationFailed, true);
  assert.equal(result.data.accounts[0]!.label, "Old");
  assert.equal(result.data.readAt.credentials, observed);
});

test("invalidation survives restart, is scoped, and fences an in-flight old result", async () => {
  const storage = new MemoryStorage();
  const cache = new PoolViewSnapshots(storage, () => {});
  await cache.view("a", false, async () => data());
  await cache.view("b", false, async () => data());
  const pending = gate<HomeViewData>();
  const started = gate<void>();
  let reads = 0;
  const read = () => {
    reads++;
    started.resolve();
    return reads === 1 ? pending.promise : Promise.resolve(data("After change"));
  };
  await cache.view("a", false, read);
  await started.promise;
  await cache.invalidate("a");
  const fresh = cache.view("a", true, read);
  pending.resolve(data("Obsolete"));
  assert.equal((await fresh).data.accounts[0]!.label, "After change");
  // The obsolete read is neither saved nor read again; the fresh read reads once after it.
  assert.equal(reads, 2);
  const restored = new PoolViewSnapshots(storage, () => {});
  assert.equal((await restored.view("b", false, async () => data())).source, "snapshot");
  await restored.invalidate();
  assert.equal(
    (await new PoolViewSnapshots(storage, () => {}).view("a", false, async () => data("Live")))
      .source,
    "live",
  );
});

test("invalidation expires the saved result after a completed revalidation", async () => {
  const jobs: Promise<void>[] = [];
  const cache = new PoolViewSnapshots(new MemoryStorage(), (work) => jobs.push(work));
  await cache.view("a", false, async () => data());
  await cache.view("a", false, async () => data("Before removal"));
  await Promise.all(jobs);
  await cache.invalidate("a");
  const result = await cache.view("a", true, async () => data("After removal"));
  assert.equal(result.data.accounts[0]!.label, "After removal");
});

test("retained views preserve app members and classify subscriptions without exposing raw Home", async () => {
  const cache = new PoolViewSnapshots(new MemoryStorage(), () => {});
  const retained = data();
  retained.accounts.push({
    ...retained.accounts[0]!,
    id: "app-key",
    provider: "typesafe",
    freshness: "never",
  });
  await cache.view("pool-a", false, async () => retained);
  const home = new PoolHome(
    new HomeClient(async () => {
      throw Error("held Home");
    }),
    "pool-a",
  );
  const member = await home.view(false, cache);
  assert.equal(member.isOwner, false);
  assert.equal(member.removals, undefined);
  assert.deepEqual(
    member.accounts.map((account) => account.id),
    ["a", "app-key"],
  );
  assert.deepEqual(member.subscriptionAccountIds, ["a"]);
  assert.equal(member.accounts[0]!.freshness, "stale");
  assert.equal(member.accounts[0]!.observedAt, observed);
  assert.equal(member.reading?.source, "snapshot");
  assert.equal("credentials" in member, false);
  assert.equal("membership" in member, false);
});

test("a failed Home branch drains the remaining reads before another revalidation may start", async () => {
  const cache = new PoolViewSnapshots(new MemoryStorage(), () => {});
  await cache.view("pool-a", false, async () => data());
  const membership = gate<Response>();
  const credentials = gate<void>();
  let reads = 0;
  const home = new PoolHome(
    new HomeClient(async (path) => {
      if (path.endsWith("/credentials")) {
        reads++;
        credentials.resolve();
        return Response.json({}, { status: 503 });
      }
      if (path.endsWith("/channel-groups")) return membership.promise;
      if (path.endsWith("/channel-group-details?channel_group_id=1"))
        return Response.json({
          channel_group_details: [{ id: 1, channel_group_id: 1, auth_id: "a" }],
        });
      if (path.endsWith("/quota/credentials/a")) return Response.json({ windows: [] });
      throw Error("Unexpected read");
    }),
    "pool-a",
  );
  await home.view(false, cache);
  await credentials.promise;
  const followUp = home.view(false, cache, true);
  membership.resolve(
    Response.json({ channel_groups: [{ id: 1, channel_name: "signalbox-pool-pool-a" }] }),
  );
  const result = await followUp;
  assert.equal(result.reading?.revalidationFailed, true);
  assert.equal(result.reading?.source, "snapshot");
  assert.equal(reads, 2);
});

test("Home writes invalidate before and after success or uncertain failure", async () => {
  let invalidations = 0;
  const client = new HomeClient(
    async (_path, init) => {
      if (init?.method === "DELETE") throw Error("lost response");
      return Response.json({ files: [] });
    },
    Date.now,
    async () => {
      invalidations++;
    },
  );
  await client.data("/credentials");
  assert.equal(invalidations, 0);
  await client.data("/access/api-keys", { method: "POST" });
  await client.data("/billing/model-prices/import/apply", { method: "POST" });
  await client.data("/quota/collect", { method: "POST" });
  assert.equal(invalidations, 0, "model keys, prices and automatic quota sampling retain the view");
  await client.data("/credentials/status", { method: "PATCH" });
  assert.equal(invalidations, 2);
  await assert.rejects(client.data("/channel-group-details/1", { method: "DELETE" }));
  assert.equal(invalidations, 4);
});

test("PoolControl persists only public in-pool data, rejects bad tokens, and strips owner-only history for members", async () => {
  const storage = new MemoryStorage();
  const key = "ab".repeat(32);
  let homeReads = 0;
  let label = "Old";
  const deps = {
    signingKey: key,
    home: async (path: string) => {
      homeReads++;
      if (path.endsWith("/channel-groups"))
        return Response.json({
          channel_groups: [{ id: 1, channel_name: "signalbox-pool-pool-a" }],
        });
      if (path.includes("/channel-group-details?"))
        return Response.json({
          channel_group_details: [{ id: 1, channel_group_id: 1, auth_id: "a" }],
        });
      if (path.endsWith("/credentials"))
        return Response.json({
          files: [
            { id: "a", provider: "codex", label },
            { id: "private", label: "Other pool" },
          ].map((file) => ({
            ...file,
            proxy_url: "socks5://fixture-proxy-user:fixture-proxy-password@proxy.invalid:1080",
            access_token: "fixture-credential-secret",
          })),
        });
      if (path.endsWith("/quota/credentials/a"))
        return Response.json({
          credential: { credential_id: "a", observed_at: observed, freshness: "fresh" },
          windows: [],
        });
      throw Error("Unexpected Home endpoint");
    },
  };
  const token = await signPoolToken(key, { pool: "pool-a", owner: "owner", organization: "org" });
  const request = (caller: string, bearer = token, fresh = false) =>
    new Request(`https://pool.example/pool/v1/pool${fresh ? "?fresh=true" : ""}`, {
      headers: { authorization: `Bearer ${bearer}`, "x-signalbox-caller": caller },
    });
  const first = await new PoolControl(storage, deps).handle(request("owner"));
  assert.equal(first.status, 200);
  assert.equal(((await first.json()) as PoolView).reading?.source, "live");
  const storedBytes = storage.writes.join("\n");
  assert.doesNotMatch(
    storedBytes,
    /fixture-proxy-user|fixture-proxy-password|proxy_url|fixture-credential-secret|access_token/,
  );
  assert.doesNotMatch(storedBytes, /Other pool|"private"/);
  assert.doesNotMatch(storedBytes, /"isOwner"|"inAccounts"|"removals"/);
  label = "Revalidated";
  const control = new PoolControl(storage, deps);
  const member = await control.handle(request("member"));
  const view = (await member.json()) as PoolView;
  assert.equal(view.reading?.source, "snapshot");
  assert.equal(view.isOwner, false);
  assert.equal(view.removals, undefined);
  assert.deepEqual(
    view.accounts.map((account) => account.id),
    ["a"],
  );
  const followUp = (await (
    await control.handle(request("member", token, true))
  ).json()) as PoolView;
  assert.equal(followUp.reading?.source, "live");
  assert.equal(followUp.isOwner, false);
  assert.equal(followUp.accounts[0]!.label, "Revalidated");
  const beforeRefusal = homeReads;
  assert.equal((await control.handle(request("owner", "bad"))).status, 401);
  assert.equal(homeReads, beforeRefusal);
  assert.ok(homeReads > 0);
});

test("a fresh revision-fenced request never joins a body captured before its baseline", async () => {
  const cache = new PoolViewSnapshots(new MemoryStorage(), () => {});
  await cache.view("a", false, async () => data("Saved"));
  const oldBody = gate<HomeViewData>();
  const started = gate<void>();
  await cache.view("a", false, () => {
    started.resolve();
    return oldBody.promise;
  });
  await started.promise;
  // The collector has committed before the caller reads its first revision head.
  let currentReads = 0;
  const fresh = cache.view("a", true, async () => {
    currentReads++;
    return data("Committed");
  });
  oldBody.resolve(data("Before commit"));
  const result = await fresh;
  assert.equal(result.source, "live");
  assert.equal(result.data.accounts[0]!.label, "Committed");
  assert.equal(currentReads, 1);
});

test("a fresh view reloads group policy changed by another Home writer", async () => {
  let policy = "last_resort";
  let groupReads = 0;
  const client = new HomeClient(async (path) => {
    if (path.endsWith("/channel-groups")) {
      groupReads++;
      return Response.json({
        channel_groups: [
          { id: 1, channel_name: "signalbox-pool-pool-a", usage_credit_policy: policy },
        ],
      });
    }
    if (path.includes("/channel-group-details?"))
      return Response.json({ channel_group_details: [] });
    if (path.endsWith("/credentials")) return Response.json({ files: [] });
    throw Error("Unexpected Home read");
  });
  const cache = new PoolViewSnapshots(new MemoryStorage(), () => {});
  const home = new PoolHome(client, "pool-a");
  assert.equal((await home.view(false, cache, true)).usageCreditPolicy, "last_resort");
  policy = "never";
  assert.equal((await home.view(false, cache, true)).usageCreditPolicy, "never");
  assert.equal(
    groupReads,
    2,
    "a committed change's fresh read cannot reuse process-local group metadata",
  );
});

test("the page's saved-only read never reads Home: a miss answers nothing, a hit starts no revalidation", async () => {
  const jobs: Promise<void>[] = [];
  const cache = new PoolViewSnapshots(new MemoryStorage(), (work) => jobs.push(work));
  let reads = 0;
  const read = async () => {
    reads++;
    return data("Live");
  };
  assert.equal(await cache.retained("a"), undefined, "nothing saved yet");
  assert.equal(reads, 0);
  await cache.view("a", true, read);
  assert.equal(reads, 1);
  const jobsBefore = jobs.length;
  assert.equal((await cache.retained("a"))?.accounts[0]!.label, "Live", "the fresh read saved it");
  assert.equal(reads, 1, "a hit reads nothing");
  assert.equal(jobs.length, jobsBefore, "and starts no revalidation");
});

test("a fresh read during a burst of invalidations reads Home once; the view is saved once they pause, so the next load hits", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const jobs: Promise<void>[] = [];
  const cache = new PoolViewSnapshots(new MemoryStorage(), (work) => jobs.push(work));
  let reads = 0;
  let invalidating = true;
  const read = async () => {
    reads++;
    if (reads > 20) throw new Error(`Home read ${reads} times for one view`);
    const label = `Read ${reads}`;
    // A Home write through the pool lands while this read runs.
    if (invalidating) await cache.invalidate("a");
    return data(label);
  };
  const settle = async () => {
    for (let index = 0; index < 20; index++) await new Promise((resolve) => setImmediate(resolve));
  };
  // The first load answers from its one read, which a write overtook, so it is not saved.
  const first = await cache.view("a", true, read);
  assert.equal(first.data.accounts[0]!.label, "Read 1");
  assert.equal(reads, 1);
  assert.equal(await cache.retained("a"), undefined);
  // Writes keep landing every half second for ten seconds: nothing reads meanwhile.
  for (let ms = 500; ms <= 10_000; ms += 500) {
    await cache.invalidate("a");
    t.mock.timers.tick(500);
    await settle();
  }
  assert.equal(reads, 1, "no read while invalidations continue");
  invalidating = false;
  // The open page reads again once its readings settle and its hint arrives, 3.5 s after the
  // last write, after the save would have woken.
  for (let ms = 0; ms < 3_500; ms += 100) {
    t.mock.timers.tick(100);
    await settle();
  }
  await cache.view("a", true, read);
  // Five seconds after the burst the next load's saved-only read is a hit.
  for (let ms = 0; ms < 1_500; ms += 100) {
    t.mock.timers.tick(100);
    await settle();
  }
  assert.equal(reads, 2, "the page's read saved the view; the background save read nothing");
  assert.equal((await cache.retained("a"))?.accounts[0]!.label, "Read 2");
  await Promise.all(jobs);
});

test("with no page open after a burst, the background save saves the view within ten seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const jobs: Promise<void>[] = [];
  const cache = new PoolViewSnapshots(new MemoryStorage(), (work) => jobs.push(work));
  let reads = 0;
  let invalidating = true;
  const read = async () => {
    reads++;
    if (reads > 10) throw new Error(`Home read ${reads} times for one view`);
    if (invalidating) await cache.invalidate("a");
    invalidating = false;
    return data(`Read ${reads}`);
  };
  const settle = async () => {
    for (let index = 0; index < 20; index++) await new Promise((resolve) => setImmediate(resolve));
  };
  // An agent's read, not a page: nothing else will read this view again.
  await cache.view("a", false, read);
  for (let ms = 0; ms < 10_000; ms += 100) {
    t.mock.timers.tick(100);
    await settle();
  }
  assert.equal(reads, 2);
  assert.equal((await cache.retained("a"))?.accounts[0]!.label, "Read 2");
  await Promise.all(jobs);
});

test("the pool's saved-only view never calls Home, and a saved view shows its reading's age", async () => {
  const cache = new PoolViewSnapshots(new MemoryStorage(), () => {});
  const home = new PoolHome(
    new HomeClient(async () => {
      throw Error("Home was called");
    }),
    "pool-a",
  );
  assert.equal(await home.savedView(true, cache), undefined, "nothing saved: no answer, no Home");
  await cache.view("pool-a", true, async () => data());
  const saved = await home.savedView(true, cache);
  assert.equal(saved?.reading?.source, "snapshot");
  assert.equal(saved?.accounts[0]!.freshness, "stale", "a saved reading is never shown as fresh");
  assert.equal(saved?.accounts[0]!.observedAt, observed, "it keeps the reading's own time");
});

test("an agent's retained read during steady invalidations reads once, and a page's fresh read after it reads once more", async () => {
  const cache = new PoolViewSnapshots(new MemoryStorage(), () => {});
  let reads = 0;
  const started = gate<void>();
  const read = async () => {
    reads++;
    if (reads > 10) throw new Error(`Home read ${reads} times`);
    started.resolve();
    // Every read is overtaken by a Home write through the pool.
    await cache.invalidate();
    return data(`Read ${reads}`);
  };
  const agent = cache.view("a", false, read);
  // The page arrives while the agent's read runs.
  await started.promise;
  const page = cache.view("a", true, read);
  assert.equal((await agent).data.accounts[0]!.label, "Read 1");
  assert.equal((await page).data.accounts[0]!.label, "Read 2");
  assert.equal(reads, 2);
});

test("fresh reads that arrive together share one Home read", async () => {
  const cache = new PoolViewSnapshots(new MemoryStorage(), () => {});
  let reads = 0;
  const read = async () => {
    reads++;
    return data("Live");
  };
  await Promise.all(Array.from({ length: 5 }, () => cache.view("a", true, read)));
  assert.equal(reads, 1);
});

test("a save waiting for invalidations to pause gives up after two minutes, and pool-wide invalidations count", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const jobs: Promise<void>[] = [];
  const cache = new PoolViewSnapshots(new MemoryStorage(), (work) => jobs.push(work));
  let reads = 0;
  let invalidating = true;
  const read = async () => {
    reads++;
    if (reads > 10) throw new Error(`Home read ${reads} times for one view`);
    if (invalidating) await cache.invalidate();
    return data(`Read ${reads}`);
  };
  const settle = async () => {
    for (let index = 0; index < 20; index++) await new Promise((resolve) => setImmediate(resolve));
  };
  await cache.view("a", true, read);
  assert.equal(reads, 1);
  // Every pool's view is invalidated every second for two minutes.
  for (let ms = 1_000; ms <= 120_000; ms += 1_000) {
    await cache.invalidate();
    t.mock.timers.tick(1_000);
    await settle();
  }
  invalidating = false;
  for (let ms = 0; ms < 10_000; ms += 1_000) {
    t.mock.timers.tick(1_000);
    await settle();
  }
  assert.equal(reads, 1, "it never read while they continued, and gave up");
  assert.equal(await cache.retained("a"), undefined, "the next fresh read saves it");
  await Promise.all(jobs);
});

test("after a write overtakes a read, an open page's read saves the view and the background save reads nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const jobs: Promise<void>[] = [];
  const cache = new PoolViewSnapshots(new MemoryStorage(), (work) => jobs.push(work));
  let reads = 0;
  let invalidating = true;
  // Each Home read takes two seconds; the first is overtaken by a Home write through the pool.
  const read = async () => {
    reads++;
    if (invalidating) await cache.invalidate();
    invalidating = false;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    return data(`Read ${reads}`);
  };
  const advance = async (ms: number) => {
    for (let at = 0; at < ms; at += 100) {
      t.mock.timers.tick(100);
      for (let index = 0; index < 20; index++)
        await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const first = cache.view("a", true, read);
  await advance(2_200);
  await first;
  // The page sees that write as a membership change and reads again at once, half a second
  // later; the background save wakes while that read runs.
  await advance(300);
  const page = cache.view("a", true, read);
  await advance(10_000);
  await page;
  assert.equal(reads, 2, "the save waited for the page's read and read nothing");
  assert.equal((await cache.retained("a"))?.accounts[0]!.label, "Read 2");
  await Promise.all(jobs);
});

test("a background save that a write overtakes tries again once writes pause", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const jobs: Promise<void>[] = [];
  const cache = new PoolViewSnapshots(new MemoryStorage(), (work) => jobs.push(work));
  let reads = 0;
  // The page's read and the save's first try are both overtaken by a write.
  const read = async () => {
    reads++;
    if (reads > 10) throw new Error(`Home read ${reads} times for one view`);
    if (reads <= 2) await cache.invalidate("a");
    return data(`Read ${reads}`);
  };
  const settle = async () => {
    for (let index = 0; index < 20; index++) await new Promise((resolve) => setImmediate(resolve));
  };
  await cache.view("a", true, read);
  for (let ms = 0; ms < 20_000; ms += 500) {
    t.mock.timers.tick(500);
    await settle();
  }
  assert.equal(reads, 3, "the second try saved it");
  assert.equal((await cache.retained("a"))?.accounts[0]!.label, "Read 3");
  await Promise.all(jobs);
});

/** A seeded generator, so a red schedule can be run again by its seed. */
function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

test("a saved view a write overtook is never handed out as saved", async () => {
  const cache = new PoolViewSnapshots(new MemoryStorage(), () => {});
  await cache.view("a", true, async () => data("Read 1"));
  assert.equal((await cache.retained("a"))?.accounts[0]!.label, "Read 1");
  await cache.invalidate("a");
  assert.equal(await cache.retained("a"), undefined, "a write through this pool");
  await cache.view("a", true, async () => data("Read 2"));
  assert.equal((await cache.retained("a"))?.accounts[0]!.label, "Read 2");
  await cache.invalidate();
  assert.equal(await cache.retained("a"), undefined, "a write through every pool");
});

// Tests of 40 seeds each, well inside a test's time limit.
for (let first = 1; first <= 200; first += 40)
  test(`generated write bursts with an open page: once writes stop the view is saved, with a bounded number of reads, seeds ${first} to ${first + 39}`, async (t) => {
    const red: string[] = [];
    const only = process.env.GEN_SEED === undefined ? undefined : Number(process.env.GEN_SEED);
    if (only !== undefined && (only < first || only > first + 39)) return;
    for (let seed = only ?? first; seed <= (only ?? first + 39); seed++) {
      await t.test(`seed ${seed}`, async (run) => {
        run.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
        const random = seeded(seed);
        const between = (low: number, high: number) =>
          low + Math.floor(random() * (high - low + 1));
        const jobs: Promise<void>[] = [];
        const cache = new PoolViewSnapshots(new MemoryStorage(), (work) => jobs.push(work));
        let reads = 0;
        /** Each read's span, to tell which a write overtook. */
        const spans: Array<{ start: number; end: number }> = [];
        const read = async () => {
          reads++;
          const span = { start: Date.now(), end: Infinity };
          spans.push(span);
          await new Promise((resolve) => setTimeout(resolve, between(5, 30) * 100));
          span.end = Date.now();
          return data(`Read ${reads}`);
        };
        const settle = async () => {
          for (let index = 0; index < 30; index++)
            await new Promise((resolve) => setImmediate(resolve));
        };
        // Writes through the pool come in bursts; after each, the open page reads once its own
        // readings settle. The first page read is the mount's.
        const period = between(25, 60) * 100;
        const pageDelay = between(20, 35) * 100;
        // Half the schedules close the page after a few bursts while the writes go on.
        const closesAt = random() < 0.5 ? between(1, 4) * period : Infinity;
        const pageReads: number[] = [0];
        for (let at = period; at < 30_000; at += period)
          if (at < closesAt) pageReads.push(at + pageDelay);
        const writes = new Set<number>();
        for (let at = period; at < 30_000; at += period)
          for (let index = 0; index < between(1, 3); index++) writes.add(at + index * 300);
        const lastPageRead = Math.max(...pageReads);
        const writeTimes: number[] = [];
        let readsAfterPage = 0;
        for (let ms = 0; ms < 60_000; ms += 100) {
          if (writes.has(ms)) {
            writeTimes.push(Date.now());
            void cache.invalidate();
          }
          if (pageReads.includes(ms)) void cache.view("a", true, read).catch(() => {});
          if (ms === lastPageRead) readsAfterPage = reads;
          run.mock.timers.tick(100);
          await settle();
        }
        // A write during the last read owes a save; a last read no write overtook saved itself.
        const last = spans.at(-1);
        const owed =
          last !== undefined && writeTimes.some((write) => write > last.start && write < last.end);
        if (owed && (await cache.retained("a")) === undefined)
          red.push(
            `seed ${seed}: LIVENESS nothing saved 30 s after the last write (period ${period}, page ${pageDelay}, closes ${closesAt})`,
          );
        // After the page's last read, only a save reads, at most its three tries.
        if (reads - readsAfterPage > 3)
          red.push(
            `seed ${seed}: BOUND ${reads - readsAfterPage} reads after the page's last read`,
          );
        await Promise.all(jobs);
      });
    }
    assert.deepEqual(red.slice(0, 10), [], `${red.length} schedules red`);
  });

// Tests of 40 seeds each, well inside a test's time limit.
for (let first = 1; first <= 240; first += 40)
  test(`generated steady writes with the page closed: the save keeps its limits and saves while it may, seeds ${first} to ${first + 39}`, async (t) => {
    const red: string[] = [];
    const only = process.env.GEN_SEED === undefined ? undefined : Number(process.env.GEN_SEED);
    if (only !== undefined && (only < first || only > first + 39)) return;
    for (let seed = only ?? first; seed <= (only ?? first + 39); seed++) {
      await t.test(`seed ${seed}`, async (run) => {
        const start = 1_000_000;
        run.mock.timers.enable({ apis: ["setTimeout", "Date"], now: start });
        const random = seeded(seed * 7_919);
        const between = (low: number, high: number) =>
          low + Math.floor(random() * (high - low + 1));
        const jobs: Promise<void>[] = [];
        const cache = new PoolViewSnapshots(new MemoryStorage(), (work) => jobs.push(work));
        const spans: Array<{ start: number; end: number }> = [];
        const read = async () => {
          const span = { start: Date.now(), end: Infinity };
          spans.push(span);
          // A write overtakes the mount's read, so the save starts once it ends.
          if (spans.length === 1) await cache.invalidate();
          await new Promise((resolve) => setTimeout(resolve, between(1, 6) * 500));
          span.end = Date.now();
          return data(`Read ${spans.length}`);
        };
        const settle = async () => {
          for (let index = 0; index < 30; index++)
            await new Promise((resolve) => setImmediate(resolve));
        };
        // Writes through the pool, closer together than the save's 3 s, until they stop for good.
        // Half the schedules pause now and then for about one of the save's quiet windows (3, 6,
        // 12, 24 s), so a write lands during the try that follows.
        const pauses = random() < 0.5;
        const writes = new Set<number>();
        const stopsAt = between(40, 400) * 500;
        for (let at = 500; at < stopsAt;)
          writes.add(
            (at +=
              pauses && random() < 0.2
                ? [3_000, 6_000, 12_000, 24_000][between(0, 3)]! + between(0, 8) * 500
                : between(1, 5) * 500),
          );
        const last = Math.max(...writes);
        void cache.view("a", true, read).catch(() => {});
        let began: number | undefined;
        let at = { reads: 0, inFlight: false };
        // Until the writes have stopped 30 s and the save's two minutes are over.
        for (
          let ms = 0;
          ms < last + 30_000 || began === undefined || Date.now() < began + 125_000;
          ms += 500
        ) {
          if (writes.has(ms)) void cache.invalidate();
          if (began === undefined && (spans[0]?.end ?? Infinity) !== Infinity)
            began = spans[0]!.end;
          if (ms === last)
            at = {
              reads: spans.length - 1,
              inFlight: spans.length > 1 && spans.at(-1)!.end === Infinity,
            };
          run.mock.timers.tick(500);
          await settle();
        }
        const own = spans.slice(1);
        const where = `seed ${seed} (writes stop at ${last} ms)`;
        if (process.env.GEN_TRACE)
          console.error(
            `TRACE began ${began! - start} writes ${[...writes].sort((x, y) => x - y).join(",")} reads ${spans.map((span) => `${span.start - start}-${span.end - start}`).join(" ")}`,
          );
        // BOUND: at most three reads of its own, none begun two minutes after the save started.
        if (own.length > 3) red.push(`${where}: BOUND ${own.length} reads of its own`);
        const late = own.find((span) => span.start - began! > 120_000);
        if (late) red.push(`${where}: BOUND a read ${late.start - began!} ms after the save began`);
        // LIVENESS: the save was still owed when writes stopped (the last read before then was
        // overtaken), with a try left and time for its quiet window, so the view is saved. The
        // window doubles per try; an open page gets 2 s once. A read still running then saves it.
        const overtaken = (span: { start: number; end: number }) =>
          [...writes].some((write) => start + write > span.start && start + write < span.end);
        const before = spans.filter((span) => span.start <= start + last);
        const needed = 3_000 * 2 ** at.reads + 2_000 + 1_000;
        const owed =
          at.inFlight ||
          (before.length > 0 &&
            overtaken(before.at(-1)!) &&
            at.reads < 3 &&
            start + last + needed < began! + 120_000);
        if (owed && (await cache.retained("a")) === undefined)
          red.push(`${where}: LIVENESS nothing saved (${at.reads} reads of its own by then)`);
        await Promise.all(jobs);
      });
    }
    assert.deepEqual(red.slice(0, 10), [], `${red.length} schedules red`);
  });
