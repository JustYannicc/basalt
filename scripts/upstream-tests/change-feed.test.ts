import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  ChangeReadRetry,
  makeChangeFeed,
} from "../../.upstream/packages/apps/src/browser/change-feed.ts";
import { viewReads } from "../../apps/pool/ui/view-reads.ts";
import { capacityReads, summaryReads, versionOf } from "../../apps/pool/ui/summary-snapshot.ts";
import {
  initialPoolState,
  poolShown,
  poolViewController,
  type PoolState,
} from "../../apps/pool/ui/pool-view-controller.ts";
import {
  summaryController,
  summaryShown,
  type SummaryQuery,
  type SummaryParts,
} from "../../apps/pool/ui/summary-controller.ts";
import { noParts } from "../../apps/pool/ui/summary-draw.ts";
import { defaultRange, rangeKey } from "../../apps/pool/ui/summary-model.ts";
import type { PoolApi } from "../../apps/pool/ui/api.ts";

// The real feed and fence; only fetch, the stream body, page activity and clocks are stand-ins.
const STREAM = "/changes";
const CURRENT = "/changes/current";
const START = 1_000_000;
const encoder = new TextEncoder();

/** Lets fetch, stream reads and promise chains settle; timers stay mocked. */
const flush = async () => {
  for (let index = 0; index < 50; index++)
    await new Promise<void>((resolve) => setImmediate(resolve));
};

function backend() {
  const heads = new Map([
    ["accounts", "1"],
    ["pool-usage", "1"],
    ["session", "1"],
  ]);
  const state = {
    identity: "viewer-a" as string | undefined,
    validUntil: undefined as number | undefined,
    streamOpens: 0,
    currentReads: 0,
    moving: false,
    /** A head read answers with the heads as they were when it was asked, this much later. */
    currentLatency: 0 as number | (() => number),
    /** Whether the next head read answers 503. */
    currentFails: () => false,
  };
  const streams: Array<{
    controller: ReadableStreamDefaultController<Uint8Array>;
    closed: boolean;
  }> = [];
  const revisions = () =>
    [...heads].map(([topic, revision]) => ({ topic, resource: "pool-a", revision }));
  const fetch = async (url: string, init?: RequestInit) => {
    if (url === STREAM) {
      state.streamOpens++;
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start: (opened) => {
          controller = opened;
        },
      });
      const entry = { controller, closed: false };
      init?.signal?.addEventListener("abort", () => {
        if (entry.closed) return;
        entry.closed = true;
        controller.error(new DOMException("aborted", "AbortError"));
      });
      streams.push(entry);
      return new Response(body, { status: 200 });
    }
    assert.equal(url, CURRENT);
    state.currentReads++;
    if (state.moving) heads.set("accounts", String(Number(heads.get("accounts")) + 1));
    const asked = revisions();
    const latency =
      typeof state.currentLatency === "function" ? state.currentLatency() : state.currentLatency;
    const fails = state.currentFails();
    if (latency > 0) await new Promise((resolve) => setTimeout(resolve, latency));
    if (fails) return new Response(null, { status: 503 });
    return new Response(
      JSON.stringify({
        revisions: asked,
        ...(state.identity === undefined ? {} : { identity: state.identity }),
        ...(state.validUntil === undefined ? {} : { validUntil: state.validUntil }),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const open = () => {
    const entry = streams.at(-1);
    assert.ok(entry && !entry.closed, "a stream is open");
    return entry;
  };
  const send = (event: string, data: unknown) =>
    open().controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  return {
    heads,
    state,
    fetch,
    streamOpen: () => streams.at(-1)?.closed === false,
    send,
    heartbeat: () => open().controller.enqueue(encoder.encode(": heartbeat\n\n")),
    handshake: (extras: { readonly validUntil?: number } = {}) =>
      send("current", {
        kind: "current",
        revisions: revisions(),
        snapshotRequired: true,
        ...(state.identity === undefined ? {} : { identity: state.identity }),
        ...extras,
      }),
    /** Commit a revision; with `notify`, the stream hints it like the dispatcher would. */
    commit: (topic: string, revision: string, notify = true) => {
      heads.set(topic, revision);
      if (notify)
        send("changed", { kind: "changed", hint: { topic, resource: "pool-a", revision } });
    },
    hint: (topic: string, revision: string) =>
      send("changed", { kind: "changed", hint: { topic, resource: "pool-a", revision } }),
    drop: () => {
      const entry = open();
      entry.closed = true;
      entry.controller.close();
    },
  };
}

function setup(t: TestContext, topics: readonly string[] = ["accounts", "session"]) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: START });
  const timers = t.mock.method(globalThis, "setTimeout");
  const server = backend();
  const originalFetch = globalThis.fetch;
  const globals = globalThis as { window?: unknown };
  const originalWindow = globals.window;
  globalThis.fetch = server.fetch as typeof fetch;
  globals.window = { addEventListener() {}, removeEventListener() {} };
  let active = true;
  const listeners = new Set<(active: boolean) => void>();
  const page = {
    isActive: () => active,
    onActiveChange: (listener: (active: boolean) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    show: (next: boolean) => {
      active = next;
      for (const listener of listeners) listener(next);
    },
  };
  const feed = makeChangeFeed({ stream: STREAM, current: CURRENT, activity: page });
  const seen = {
    refreshes: 0,
    dataReads: 0,
    revoked: 0,
    applied: [] as Array<Record<string, string>>,
    rejected: [] as unknown[],
  };
  let held: Promise<void> | undefined;
  /** Holds the next data reads until the returned function releases them. */
  const hold = () => {
    let release!: () => void;
    held = new Promise((resolve) => {
      release = resolve;
    });
    return () => {
      held = undefined;
      release();
    };
  };
  const watch = feed.watch({
    topics,
    refresh: async () => {
      seen.refreshes++;
      try {
        seen.applied.push(
          await watch.read(async () => {
            seen.dataReads++;
            // The body is what the backend held when the data read started.
            const body = Object.fromEntries(server.heads);
            await held;
            return body;
          }),
        );
      } catch (error) {
        seen.rejected.push(error);
      }
    },
    revoked: () => {
      seen.revoked++;
    },
  });
  t.after(() => {
    feed.close();
    globalThis.fetch = originalFetch;
    globals.window = originalWindow;
  });
  return { server, feed, watch, page, seen, hold, timers };
}

test("nothing reads before the handshake; a committed revision reads once and repeats read nothing", async (t) => {
  const { server, seen } = setup(t);
  await flush();
  assert.equal(server.state.streamOpens, 1);
  assert.equal(seen.dataReads, 0, "no snapshot is forced before the handshake");
  server.handshake();
  await flush();
  assert.equal(seen.refreshes, 1);
  assert.deepEqual(seen.applied.at(-1), { accounts: "1", "pool-usage": "1", session: "1" });

  server.commit("accounts", "2");
  await flush();
  assert.equal(seen.refreshes, 2);
  assert.equal(seen.applied.at(-1)?.accounts, "2");

  // A duplicate, an older one, and a topic this watch does not read.
  server.hint("accounts", "2");
  server.hint("accounts", "1");
  server.commit("pool-usage", "7");
  await flush();
  assert.equal(seen.refreshes, 2, "covered and unrelated hints read nothing");
  assert.equal(seen.dataReads, 2);
});

test("hints during a read coalesce, and the read never shows an outpaced body", async (t) => {
  const { server, seen, hold } = setup(t);
  await flush();
  server.handshake();
  await flush();
  const release = hold();
  server.commit("accounts", "2");
  await flush();
  assert.equal(seen.refreshes, 2);
  server.commit("accounts", "3");
  server.commit("accounts", "4");
  await flush();
  release();
  await flush();
  assert.equal(seen.refreshes, 2, "the in-flight read absorbed both hints");
  assert.deepEqual(
    seen.applied.map((body) => body.accounts),
    ["1", "4"],
    "the body read at revision 2 was rejected by its after-read and never applied",
  );
  assert.equal(seen.dataReads, 3, "one retry inside the same refresh");
});

test("a request made during a read is not lost", async (t) => {
  const { server, watch, seen, hold } = setup(t);
  await flush();
  server.handshake();
  await flush();
  const release = hold();
  watch.request();
  await flush();
  assert.equal(seen.refreshes, 2);
  watch.request();
  release();
  await flush();
  assert.equal(seen.refreshes, 3, "the mid-read request reads once more");
  await flush();
  assert.equal(seen.refreshes, 3);
});

test("a hidden page reads nothing; showing it handshakes and reads only if heads moved", async (t) => {
  const { server, page, seen } = setup(t);
  await flush();
  server.handshake();
  await flush();
  page.show(false);
  await flush();
  assert.equal(server.streamOpen(), false, "hidden pages hold no stream");
  const before = { ...server.state };
  server.commit("accounts", "2", false);
  t.mock.timers.tick(10 * 60_000);
  await flush();
  assert.equal(server.state.currentReads, before.currentReads);
  assert.equal(seen.dataReads, 1);

  page.show(true);
  await flush();
  assert.equal(server.state.streamOpens, 2);
  assert.equal(seen.dataReads, 1, "showing the page reads nothing before its handshake");
  server.handshake();
  await flush();
  assert.equal(seen.refreshes, 2);
  assert.equal(seen.applied.at(-1)?.accounts, "2");

  page.show(false);
  page.show(true);
  await flush();
  server.handshake();
  await flush();
  assert.equal(seen.refreshes, 2, "the same heads after a return read nothing");
});

test("a reconnect reads once for missed heads and never for unchanged ones", async (t) => {
  const { server, seen } = setup(t);
  await flush();
  server.handshake();
  await flush();
  server.drop();
  await flush();
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(server.state.streamOpens, 2);
  server.handshake();
  await flush();
  assert.equal(seen.refreshes, 1, "same heads: zero reads");

  server.drop();
  server.commit("accounts", "2", false);
  await flush();
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(server.state.streamOpens, 3);
  server.handshake();
  await flush();
  assert.equal(seen.refreshes, 2, "missed heads: exactly one read");
  assert.equal(seen.applied.at(-1)?.accounts, "2");
});

test("a request made while the page is hidden reads on the handshake that shows it", async (t) => {
  const { server, page, seen, watch } = setup(t);
  await flush();
  server.handshake();
  await flush();
  page.show(false);
  await flush();
  watch.request();
  await flush();
  assert.equal(seen.refreshes, 1, "a hidden page reads nothing");
  page.show(true);
  await flush();
  server.handshake();
  await flush();
  assert.equal(seen.refreshes, 2, "the request is still owed, though no head moved");
});

test("a read parked by hiding reads again on the handshake that shows the page", async (t) => {
  const { server, page, seen, watch } = setup(t);
  await flush();
  server.handshake();
  await flush();
  // The read starts, and the page is hidden before it reads any data.
  watch.request();
  page.show(false);
  await flush();
  assert.equal(seen.rejected.length, 1, "parked by hiding");
  page.show(true);
  await flush();
  server.handshake();
  await flush();
  assert.equal(seen.refreshes, 3, "read again, though no head moved");
  assert.equal(seen.applied.length, 2);
});

test("a read whose heads could not be read reads again on the next handshake", async (t) => {
  const { server, seen, watch } = setup(t);
  await flush();
  server.handshake();
  await flush();
  server.state.currentFails = () => true;
  watch.request();
  await flush();
  assert.equal(seen.rejected.length, 1, "the head route answered 503");
  server.state.currentFails = () => false;
  server.drop();
  await flush();
  t.mock.timers.tick(1_000);
  await flush();
  server.handshake();
  await flush();
  assert.equal(seen.applied.length, 2, "read again, though no head moved");
});

test("revocation discards the in-flight body and ends the feed", async (t) => {
  const { server, feed, seen, hold } = setup(t);
  await flush();
  server.handshake();
  await flush();
  const release = hold();
  server.commit("accounts", "2");
  await flush();
  server.send("revoked", {});
  await flush();
  assert.equal(seen.revoked, 1);
  release();
  await flush();
  assert.equal(seen.applied.length, 1, "the body read before revocation is never applied");
  assert.equal(seen.rejected.length, 1);
  assert.equal(feed.status(), "revoked");
  t.mock.timers.tick(10 * 60_000);
  await flush();
  assert.equal(server.state.streamOpens, 1, "a revoked feed never reconnects");
});

test("a changed identity ends access and discards the old principal's body", async (t) => {
  const { server, feed, seen, hold } = setup(t);
  await flush();
  server.handshake();
  await flush();
  const release = hold();
  server.commit("accounts", "2");
  await flush();
  // Signed out and in as someone else while the data read was in flight.
  server.state.identity = "viewer-b";
  release();
  await flush();
  assert.equal(seen.revoked, 1);
  assert.equal(seen.applied.length, 1);
  assert.equal(feed.status(), "revoked");
});

test("heads missing their identity after one was recorded are never accepted", async (t) => {
  const { server, feed, seen } = setup(t);
  await flush();
  server.handshake();
  await flush();
  server.state.identity = undefined;
  server.commit("accounts", "2");
  await flush();
  assert.equal(seen.applied.length, 1);
  assert.equal(seen.rejected.length, 1);
  assert.notEqual(feed.status(), "revoked", "a missing identity rejects without ending access");
});

test("the earliest server deadline reads once and survives a later accepted read", async (t) => {
  const { server, seen } = setup(t);
  await flush();
  server.state.validUntil = START + 60_000;
  server.handshake({ validUntil: START + 5_000 });
  await flush();
  assert.equal(seen.refreshes, 1);
  t.mock.timers.tick(4_999);
  await flush();
  assert.equal(seen.refreshes, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(seen.refreshes, 2, "the handshake deadline was kept by the accepted read");
  await flush();
  assert.equal(seen.refreshes, 2, "a passed deadline does not read again in a loop");
  t.mock.timers.tick(55_000);
  await flush();
  assert.equal(seen.refreshes, 3, "the head route's later deadline still applies");
});

test("a stream lost during a read is never accepted as live", async (t) => {
  const { server, feed, seen, hold } = setup(t);
  await flush();
  server.handshake();
  await flush();
  const release = hold();
  server.commit("accounts", "2");
  await flush();
  server.drop();
  await flush();
  release();
  await flush();
  assert.equal(
    seen.dataReads,
    2,
    "stable authorized heads retain the completed body across transport loss",
  );
  assert.equal(seen.applied.at(-1)?.accounts, "2");
  assert.equal(feed.status(), "paused", "data accepted without a stream is labelled, not live");
});

test("a stream that never handshakes reads once and says live updates are paused", async (t) => {
  const { server, feed, seen } = setup(t);
  await flush();
  assert.equal(seen.dataReads, 0);
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(seen.refreshes, 1);
  assert.equal(seen.applied.length, 1);
  assert.equal(feed.status(), "paused");
  assert.ok(server.state.currentReads >= 2);
});

test("a read hidden mid-flight does no more data work until the foreground handshake", async (t) => {
  const { server, page, seen, hold } = setup(t);
  await flush();
  server.handshake();
  await flush();
  const release = hold();
  server.commit("accounts", "2");
  await flush();
  assert.equal(seen.dataReads, 2);
  // Heads move under the held read, so it would otherwise retry with more data work.
  server.commit("accounts", "3");
  await flush();
  page.show(false);
  await flush();
  release();
  await flush();
  assert.equal(seen.dataReads, 2, "no retry ran while hidden");
  assert.equal(seen.applied.length, 1, "the outpaced body was not applied");
  t.mock.timers.tick(10 * 60_000);
  await flush();
  assert.equal(seen.dataReads, 2, "a hidden page makes no reads at all");
  page.show(true);
  await flush();
  assert.equal(seen.dataReads, 2, "nothing reads before the foreground handshake");
  server.handshake();
  await flush();
  assert.equal(seen.dataReads, 3, "the parked read runs once after the handshake");
  assert.equal(seen.applied.at(-1)?.accounts, "3");
});

test("independent parts publish behind their own fences without accepting a superseded body", async (t) => {
  const { server, watch } = setup(t);
  await flush();
  server.handshake();
  await flush();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const published: Array<{ part: string; revision: string; version: string }> = [];
  const capacity = watch.read(
    async () => {
      const revision = server.heads.get("accounts")!;
      await held;
      return revision;
    },
    (revision, version) => published.push({ part: "capacity", revision, version }),
  );
  await watch.read(
    async () => "1",
    (revision, version) => published.push({ part: "usage", revision, version }),
  );
  assert.deepEqual(
    published.map(({ part }) => part),
    ["usage"],
  );
  server.commit("accounts", "2", false);
  release();
  await capacity;
  assert.deepEqual(
    published.map(({ part, revision }) => ({ part, revision })),
    [
      { part: "usage", revision: "1" },
      { part: "capacity", revision: "2" },
    ],
  );
  assert.notEqual(published[0]!.version, published[1]!.version);
});

test("a progressive publisher never receives a body after access ends", async (t) => {
  const { server, watch } = setup(t);
  await flush();
  server.handshake();
  await flush();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const published: string[] = [];
  const read = watch
    .read(
      async () => {
        await held;
        return "protected";
      },
      (value) => published.push(value),
    )
    .catch(() => undefined);
  await flush();
  server.send("revoked", {});
  await flush();
  release();
  await read;
  assert.deepEqual(published, []);
});

test("a heartbeat reconfirms a moving-head failure after heads settle, then healthy heartbeats read nothing", async (t) => {
  const { server, seen } = setup(t);
  await flush();
  server.state.moving = true;
  server.handshake();
  await flush();
  assert.equal(seen.rejected.length, 1);
  assert.equal(seen.applied.length, 0, "no body from the three moving attempts was accepted");
  assert.equal(seen.dataReads, 3);
  server.state.moving = false;
  t.mock.timers.tick(500);
  server.heartbeat();
  await flush();
  assert.equal(seen.applied.length, 1, "settled content recovers without a manual request");
  assert.equal(seen.applied[0]?.accounts, server.heads.get("accounts"));
  assert.equal(seen.dataReads, 4, "one fenced reconfirm reads the stable body once");
  const accepted = { ...server.state };
  for (let beat = 0; beat < 4; beat++) {
    t.mock.timers.tick(15_000);
    server.heartbeat();
    await flush();
  }
  assert.equal(seen.dataReads, 4, "healthy heartbeats add no body read");
  assert.equal(
    server.state.currentReads,
    accepted.currentReads,
    "healthy heartbeats add no head read",
  );
  assert.equal(server.state.streamOpens, 1, "reconfirmation retains the existing stream");
});

test("only failed reads schedule three reconfirms; never-settling heads stay fail-closed and manual retry recovers", async (t) => {
  const { server, seen, watch, timers } = setup(t);
  await flush();
  server.state.moving = true;
  server.handshake();
  await flush();
  assert.equal(seen.rejected.length, 1);
  assert.deepEqual(
    timers.mock.calls
      .filter((call) => [1000, 3000, 9000].includes(call.arguments[1] ?? 0))
      .map((call) => call.arguments[1]),
    [1000],
  );
  for (const delay of [1000, 3000, 9000]) {
    const before = seen.refreshes;
    t.mock.timers.tick(delay - 1);
    await flush();
    assert.equal(seen.refreshes, before, "no read before the failed-state backoff ends");
    t.mock.timers.tick(1);
    await flush();
    assert.equal(seen.refreshes, before + 1);
  }
  assert.equal(seen.refreshes, 4, "initial refresh plus exactly three automatic reconfirms");
  assert.equal(seen.applied.length, 0, "never-settling heads stay fail-closed");
  assert.equal(seen.rejected.length, 4);
  assert.deepEqual(
    timers.mock.calls
      .filter((call) => [1000, 3000, 9000].includes(call.arguments[1] ?? 0))
      .map((call) => call.arguments[1]),
    [1000, 3000, 9000],
  );
  t.mock.timers.tick(15000);
  server.heartbeat();
  await flush();
  assert.equal(seen.refreshes, 4, "a heartbeat cannot evade the automatic cap");
  server.state.moving = false;
  watch.request();
  await flush();
  assert.equal(
    seen.applied.length,
    1,
    "manual retry remains available after automatic recovery is exhausted",
  );
  assert.equal(seen.applied[0]?.accounts, server.heads.get("accounts"));
});

test("failed-state recovery accepts settled heads after one second without another signal", async (t) => {
  const { server, seen, timers } = setup(t);
  await flush();
  server.state.moving = true;
  server.handshake();
  await flush();
  assert.equal(seen.rejected.length, 1);
  server.state.moving = false;
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(seen.applied.length, 1);
  assert.equal(seen.refreshes, 2);
  const before = {
    heads: server.state.currentReads,
    bodies: seen.dataReads,
    timers: timers.mock.callCount(),
  };
  t.mock.timers.tick(13000);
  await flush();
  assert.deepEqual(
    { heads: server.state.currentReads, bodies: seen.dataReads, timers: timers.mock.callCount() },
    before,
    "a healthy idle window schedules zero timers and reads nothing",
  );
});

for (const signal of ["heartbeat", "handshake", "change", "manual"]) {
  test(`a ${signal} cancels the pending failure timer before its recovery read`, async (t) => {
    const { server, seen, watch, timers } = setup(t);
    await flush();
    server.state.moving = true;
    server.handshake();
    await flush();
    server.state.moving = false;
    if (signal === "heartbeat") server.heartbeat();
    else if (signal === "handshake") server.handshake();
    else if (signal === "change")
      server.commit("accounts", String(Number(server.heads.get("accounts")) + 1));
    else watch.request();
    await flush();
    assert.equal(seen.applied.length, 1);
    const before = seen.refreshes;
    const scheduled = timers.mock.callCount();
    t.mock.timers.tick(13000);
    await flush();
    assert.equal(seen.refreshes, before, "the cancelled timer causes no duplicate read");
    assert.equal(
      timers.mock.callCount(),
      scheduled,
      "success schedules no replacement recovery timer",
    );
  });
}

test("hidden and unmounted watches cancel pending failure recovery", async (t) => {
  const { server, seen, page, watch } = setup(t);
  await flush();
  server.state.moving = true;
  server.handshake();
  await flush();
  page.show(false);
  const hidden = seen.refreshes;
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(seen.refreshes, hidden);
  page.show(true);
  await flush();
  server.handshake();
  await flush();
  assert.equal(seen.rejected.length, 2);
  watch.stop();
  const stopped = seen.refreshes;
  t.mock.timers.tick(13000);
  await flush();
  assert.equal(seen.refreshes, stopped);
});

test("a failed watch's heartbeat reconfirm still rejects a changed principal before reading or publishing a body", async (t) => {
  const { server, seen, feed } = setup(t);
  await flush();
  server.state.moving = true;
  server.handshake();
  await flush();
  assert.equal(seen.rejected.length, 1);
  server.state.moving = false;
  server.state.identity = "viewer-b";
  t.mock.timers.tick(500);
  server.heartbeat();
  await flush();
  assert.equal(feed.status(), "revoked");
  assert.equal(seen.revoked, 1);
  assert.equal(seen.dataReads, 3, "a different principal receives no body from the old watch");
  assert.deepEqual(seen.applied, []);
});

test("a delayed failure reconfirm rejects a changed principal and cancels further retries", async (t) => {
  const { server, seen, feed, timers } = setup(t);
  await flush();
  server.state.moving = true;
  server.handshake();
  await flush();
  server.state.moving = false;
  server.state.identity = "viewer-b";
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(feed.status(), "revoked");
  assert.equal(seen.revoked, 1);
  assert.equal(seen.dataReads, 3);
  assert.deepEqual(seen.applied, []);
  const scheduled = timers.mock.callCount();
  t.mock.timers.tick(13000);
  await flush();
  assert.equal(timers.mock.callCount(), scheduled, "ended access schedules no recovery timer");
});

for (const hint of ["foreign", "old", "acknowledged"]) {
  test(`a ${hint} hint that does not refresh this watch preserves its pending recovery`, async (t) => {
    const { server, seen, feed } = setup(t);
    await flush();
    if (hint === "old") {
      server.handshake();
      await flush();
    }
    const accepted = seen.applied.length;
    server.state.moving = true;
    if (hint === "old") server.commit("accounts", "2");
    else server.handshake();
    await flush();
    assert.equal(seen.rejected.length, 1);
    server.state.moving = false;
    t.mock.timers.tick(500);
    await flush();
    const before = seen.refreshes;
    if (hint === "foreign") server.commit("pool-usage", "2");
    else if (hint === "old") server.hint("accounts", "1");
    else {
      server.commit("pool-usage", "2", false);
      feed.acknowledge([{ topic: "pool-usage", resource: "pool-a", revision: "2" }]);
    }
    await flush();
    assert.equal(seen.refreshes, before, "the ignored hint starts no unrelated read");
    t.mock.timers.tick(500);
    await flush();
    assert.equal(seen.refreshes, before + 1, "the original one-second recovery still runs");
    assert.equal(
      seen.applied.length,
      accepted + 1,
      "settled content is accepted inside the original budget",
    );
    assert.equal(seen.applied.at(-1)?.accounts, server.heads.get("accounts"));
  });
}

for (const repeated of [false, true]) {
  test(`a foreground handshake resets an exhausted budget${repeated ? " without duplicate in-flight cycles" : ""}`, async (t) => {
    const { server, seen, page, hold, timers } = setup(t);
    await flush();
    server.state.moving = true;
    server.handshake();
    await flush();
    for (const delay of [1000, 3000, 9000]) {
      t.mock.timers.tick(delay);
      await flush();
    }
    assert.equal(seen.refreshes, 4);
    assert.equal(seen.applied.length, 0);
    server.state.moving = false;
    const release = repeated ? hold() : () => {};
    page.show(false);
    page.show(true);
    await flush();
    server.handshake();
    await flush();
    assert.equal(seen.refreshes, 5, "a new foreground handshake starts one fresh bounded cycle");
    if (repeated)
      for (let index = 0; index < 3; index++) {
        page.show(false);
        page.show(true);
        await flush();
        server.handshake();
        await flush();
        assert.equal(seen.refreshes, 5, "an in-flight recovery is not duplicated");
      }
    release();
    await flush();
    assert.equal(seen.applied.length, 1, "stable heads recover on return to the tab");
    const before = { reads: seen.refreshes, timers: timers.mock.callCount() };
    t.mock.timers.tick(13000);
    await flush();
    assert.deepEqual(
      { reads: seen.refreshes, timers: timers.mock.callCount() },
      before,
      "the now-healthy cycle schedules zero timers and performs no reads",
    );
  });
}

/**
 * The pool's App tab while an aged reading is collected and the pool serves traffic: collection
 * writes the reading every half second for ten seconds (pool-readings), requests land every half
 * second throughout (pool-usage). The view's Home read takes 1.4 s, the summary 3 s, capacity
 * 0.5 s. Before, every attempt saw its heads move: the view showed nothing until collection
 * stopped, after nine Home reads, and every read made two head reads of its own.
 */
test("the pool App tab paints after one shared head read and one read per part, and follows moving heads only once they settle", async (t) => {
  const { server, feed, watch: harness } = setup(t, ["session"]);
  // Only the tab's own three watches read here.
  harness.stop();
  server.heads.set("pool-readings", "1");
  const reads = { view: 0, summary: 0, capacity: 0 };
  const viewReadStarts: number[] = [];
  const firstShown: Partial<Record<keyof typeof reads, number>> = {};
  const failed: unknown[] = [];
  let lastViewReadings: string | undefined;
  const part = (
    name: keyof typeof reads,
    options: typeof viewReads | typeof summaryReads | typeof capacityReads,
    duration: number,
  ) => {
    const watch = feed.watch({
      ...options,
      refresh: async () => {
        try {
          const readings = await watch.read(async () => {
            reads[name]++;
            if (name === "view") viewReadStarts.push(Date.now() - START);
            const readings = server.heads.get("pool-readings");
            await new Promise((resolve) => setTimeout(resolve, duration));
            return readings;
          });
          firstShown[name] ??= Date.now() - START;
          if (name === "view") lastViewReadings = readings;
        } catch (error) {
          failed.push(error);
        }
      },
    });
    t.after(() => watch.stop());
  };
  part("view", viewReads, 1_400);
  // As the summary hook reads: capacity's own watch checks only the heads, and capacity's body
  // is read through that watch beside the summary's.
  const body = (name: "summary" | "capacity", duration: number) => async () => {
    reads[name]++;
    await new Promise((resolve) => setTimeout(resolve, duration));
  };
  const capacity = feed.watch({
    ...capacityReads,
    refresh: () =>
      capacity
        .read(async () => undefined, undefined, { dataFree: true })
        .catch((error) => {
          failed.push(error);
        }),
  });
  const summary = feed.watch({
    ...summaryReads,
    refresh: async () => {
      try {
        await Promise.all([
          summary.read(body("summary", 3_000)).then(() => {
            firstShown.summary ??= Date.now() - START;
          }),
          capacity.read(body("capacity", 500)).then(() => {
            firstShown.capacity ??= Date.now() - START;
          }),
        ]);
      } catch (error) {
        failed.push(error);
      }
    },
  });
  t.after(() => {
    summary.stop();
    capacity.stop();
  });
  await flush();
  const headsBefore = server.state.currentReads;
  server.handshake();
  await flush();
  let readings = 1;
  let usage = 1;
  let headsAtPaint: number | undefined;
  for (let ms = 100; ms <= 30_000; ms += 100) {
    if (ms % 500 === 0) {
      if (ms <= 10_000) server.commit("pool-readings", String(++readings));
      server.commit("pool-usage", String(++usage));
    }
    if (ms % 5_000 === 0) server.heartbeat();
    t.mock.timers.tick(100);
    await flush();
    if (headsAtPaint === undefined && Object.keys(firstShown).length === 3)
      headsAtPaint = server.state.currentReads - headsBefore;
  }
  const heads = server.state.currentReads - headsBefore;
  assert.deepEqual(failed, [], "no part ever says it could not confirm");
  assert.ok(
    (firstShown.view ?? Infinity) <= 1_500 &&
      (firstShown.summary ?? Infinity) <= 3_100 &&
      (firstShown.capacity ?? Infinity) <= 600,
    `each part is on screen from its first read: ${JSON.stringify(firstShown)}`,
  );
  assert.equal(
    headsAtPaint,
    4,
    "before the page is painted: one head read shared by the three parts, and one after each body",
  );
  assert.deepEqual(
    viewReadStarts,
    [0, 12_000],
    "the view reads Home once to paint and once 2 s after collection's last write",
  );
  assert.equal(lastViewReadings, String(readings), "after collection stops, the view caught up");
  // Usage never pauses here, so the summary and capacity follow it once per 15 s.
  assert.deepEqual(reads, { view: 2, summary: 2, capacity: 2 }, "reads per part in 30 s");
  assert.equal(
    heads,
    11,
    "head reads for the page load in 30 s: two per body read, the first one shared, and one per heads-only check",
  );
});

test("a settling watch waits only for its settling topics: membership, access and requests read at once", async (t) => {
  const { server, feed, watch: harness } = setup(t, ["session"]);
  harness.stop();
  server.heads.set("pool-readings", "1");
  server.heads.set("membership", "1");
  server.heads.set("accounts", "1");
  let reads = 0;
  const view = feed.watch({
    ...viewReads,
    refresh: () => view.read(async () => ++reads).catch(() => undefined),
  });
  t.after(() => view.stop());
  await flush();
  server.handshake();
  await flush();
  assert.equal(reads, 1);
  server.commit("pool-readings", "2");
  t.mock.timers.tick(100);
  await flush();
  assert.equal(reads, 1, "a reading's hint waits for readings to settle");
  server.commit("membership", "2");
  await flush();
  assert.equal(reads, 2, "a membership hint reads at once, the waiting reading with it");
  server.commit("accounts", "2");
  await flush();
  assert.equal(reads, 3, "an accounts hint reads at once too");
  server.commit("pool-readings", "3");
  t.mock.timers.tick(100);
  await flush();
  view.request({ settle: true });
  await flush();
  assert.equal(reads, 3, "a settling request waits with the reading");
  view.request();
  await flush();
  assert.equal(reads, 4, "a person's request reads at once");
  t.mock.timers.tick(2_000);
  await flush();
  assert.equal(reads, 4, "the read covered the waiting reading");
});

test("a settling read accepted behind a hint its head read lagged reads again once, at the longest wait, never back to back", async (t) => {
  const { server, feed, watch: harness } = setup(t, ["session"]);
  harness.stop();
  server.heads.set("pool-readings", "1");
  const shown: Array<string | undefined> = [];
  const view = feed.watch({
    ...viewReads,
    refresh: () =>
      view
        .read(async () => {
          if (shown.length > 8) throw new Error("the view reads in a loop");
          return server.heads.get("pool-readings");
        })
        .then((value) => void shown.push(value))
        .catch(() => undefined),
  });
  t.after(() => view.stop());
  await flush();
  server.handshake();
  await flush();
  assert.deepEqual(shown, ["1"]);
  // The stream tells of revision 2; the heads a read gets still say 1.
  server.hint("pool-readings", "2");
  for (let ms = 0; ms < 14_000; ms += 500) {
    t.mock.timers.tick(500);
    await flush();
  }
  assert.deepEqual(shown, ["1", "1"], "one read after the hint, accepted behind; no loop");
  server.heads.set("pool-readings", "2");
  for (let ms = 0; ms < 4_000; ms += 500) {
    t.mock.timers.tick(500);
    await flush();
  }
  assert.deepEqual(shown, ["1", "1", "2"], "it read once more, 15 s later, and caught up");
});

test("a settling read never puts heads older than what it shows on screen", async (t) => {
  const { server, feed, watch: harness } = setup(t, ["session"]);
  harness.stop();
  server.heads.set("pool-readings", "2");
  const shown: Array<string | undefined> = [];
  const view = feed.watch({
    ...viewReads,
    refresh: () =>
      view
        .read(async () => server.heads.get("pool-readings"))
        .then((value) => void shown.push(value))
        .catch(() => undefined),
  });
  t.after(() => view.stop());
  await flush();
  server.handshake();
  await flush();
  assert.deepEqual(shown, ["2"]);
  // A head read that answers from older heads than the page shows, then a newer hint.
  server.heads.set("pool-readings", "1");
  server.hint("pool-readings", "3");
  await flush();
  t.mock.timers.tick(2_100);
  await flush();
  assert.deepEqual(shown, ["2"], "the older read is not shown");
});

test("the pool view alone paints from one Home read and two head reads while its readings move", async (t) => {
  const { server, feed, watch: harness } = setup(t, ["session"]);
  harness.stop();
  server.heads.set("pool-readings", "1");
  let homeReads = 0;
  let shownAt: number | undefined;
  const view = feed.watch({
    ...viewReads,
    refresh: () =>
      view
        .read(async () => {
          homeReads++;
          await new Promise((resolve) => setTimeout(resolve, 1_400));
          return undefined;
        })
        .then(() => void (shownAt ??= Date.now() - START))
        .catch(() => undefined),
  });
  t.after(() => view.stop());
  await flush();
  const headsBefore = server.state.currentReads;
  server.handshake();
  await flush();
  let headsAtPaint: number | undefined;
  for (let ms = 100; ms <= 1_600; ms += 100) {
    if (ms % 200 === 0) server.commit("pool-readings", String(ms));
    t.mock.timers.tick(100);
    await flush();
    if (headsAtPaint === undefined && shownAt !== undefined)
      headsAtPaint = server.state.currentReads - headsBefore;
  }
  assert.equal(shownAt, 1_400, "on screen as soon as its one body is back");
  assert.equal(homeReads, 1, "a readings move never repeats the body");
  assert.equal(headsAtPaint, 2, "one head read before the body and one after");
});

test("summary and capacity are never combined across a membership change: the part that saw it reads again, and so does the other", async (t) => {
  const { server, feed, watch: harness } = setup(t, ["session"]);
  harness.stop();
  server.heads.set("membership", "1");
  const versions: Record<"summary" | "capacity", string[]> = { summary: [], capacity: [] };
  const bodies = { summary: 0, capacity: 0 };
  const part = (
    name: "summary" | "capacity",
    options: typeof summaryReads | typeof capacityReads,
    duration: number,
  ) => {
    const watch = feed.watch({
      ...options,
      refresh: () =>
        watch
          .read(
            async () => {
              bodies[name]++;
              await new Promise((resolve) => setTimeout(resolve, duration));
            },
            (_value, _version, receipt) => void versions[name].push(versionOf(receipt)),
          )
          .catch(() => undefined),
    });
    t.after(() => watch.stop());
  };
  part("summary", summaryReads, 300);
  part("capacity", capacityReads, 1_000);
  await flush();
  server.handshake();
  await flush();
  for (let ms = 100; ms <= 5_000; ms += 100) {
    // A member is added while capacity's body runs, after the summary's was accepted.
    if (ms === 500) server.commit("membership", "2");
    t.mock.timers.tick(100);
    await flush();
  }
  assert.notEqual(
    versions.summary[0],
    versions.capacity.at(-1),
    "the first pair differs, so it is not coherent",
  );
  assert.equal(bodies.capacity, 2, "capacity's body ran again for the membership move");
  assert.equal(
    versions.capacity.length,
    1,
    "the body read across the membership move was never shown; only the one read after it",
  );
  assert.match(versions.capacity[0]!, /membership:[^=]*=2/);
  assert.equal(
    versions.summary.length,
    2,
    "the summary read again at once for the membership move",
  );
  assert.equal(
    versions.summary.at(-1),
    versions.capacity.at(-1),
    "then both stand on the same heads",
  );
});

test("a settling request made during the watch's own read is not lost, and waits like a readings hint", async (t) => {
  const { server, feed, watch: harness } = setup(t, ["session"]);
  harness.stop();
  const starts: number[] = [];
  let requestDuringRead = true;
  const view = feed.watch({
    ...viewReads,
    refresh: () =>
      view
        .read(async () => {
          starts.push(Date.now() - START);
          if (requestDuringRead) {
            requestDuringRead = false;
            view.request({ settle: true });
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        })
        .catch(() => undefined),
  });
  t.after(() => view.stop());
  await flush();
  server.handshake();
  await flush();
  for (let ms = 100; ms <= 5_000; ms += 100) {
    t.mock.timers.tick(100);
    await flush();
  }
  assert.deepEqual(starts, [0, 2_000], "the request read once more, two seconds after it was made");
});

test("a hint on a key no head read returns reads at most twice, then waits; a change missed while the stream was down reads on reconnect", async (t) => {
  const { server, feed, watch: harness } = setup(t, ["session"]);
  harness.stop();
  server.heads.set("pool-readings", "1");
  let reads = 0;
  const view = feed.watch({
    ...viewReads,
    refresh: () => view.read(async () => void reads++).catch(() => undefined),
  });
  t.after(() => view.stop());
  await flush();
  server.handshake();
  await flush();
  assert.equal(reads, 1);
  // The stream names a resource the head reads never carry.
  server.send("changed", {
    kind: "changed",
    hint: { topic: "pool-readings", resource: "pool-b", revision: "9" },
  });
  await flush();
  for (let ms = 0; ms < 120_000; ms += 1_000) {
    t.mock.timers.tick(1_000);
    if (ms % 10_000 === 0) server.heartbeat();
    await flush();
  }
  assert.ok(reads <= 3, `bounded while nothing new arrives: ${reads} reads`);
  const before = reads;
  // The stream drops, and a reading changes while no stream can tell of it.
  server.drop();
  server.heads.set("pool-readings", "2");
  await flush();
  for (let ms = 0; ms < 5_000; ms += 500) {
    t.mock.timers.tick(500);
    await flush();
  }
  server.handshake();
  await flush();
  assert.equal(reads, before + 1, "the reconnect's handshake showed the change and read it once");
});

test("an urgent hint a read already covered does not make the next readings hint read at once", async (t) => {
  const { server, feed, watch: harness } = setup(t, ["session"]);
  harness.stop();
  server.heads.set("pool-readings", "1");
  server.heads.set("membership", "1");
  const starts: number[] = [];
  const view = feed.watch({
    ...viewReads,
    refresh: () =>
      view
        .read(async () => {
          starts.push(Date.now() - START);
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        })
        .catch(() => undefined),
  });
  t.after(() => view.stop());
  await flush();
  server.handshake();
  await flush();
  const tick = async (until: number, at: (ms: number) => void = () => {}) => {
    for (let ms = Date.now() - START + 100; ms <= until; ms += 100) {
      at(ms);
      t.mock.timers.tick(100);
      await flush();
    }
  };
  // A member is added while the first body runs: that read repeats and covers it.
  await tick(3_000, (ms) => ms === 200 && server.commit("membership", "2"));
  assert.deepEqual(starts, [0, 1_000], "the membership move repeated the body at once");
  server.commit("pool-readings", "2");
  await flush();
  await tick(4_900);
  assert.equal(starts.length, 2, "the readings hint waits, as if no membership hint had come");
  await tick(5_500);
  assert.equal(starts.length, 3);
});

test("a read whose readings moved only during its body reads again once they settle, and shows the move", async (t) => {
  const { server, feed, watch: harness } = setup(t, ["session"]);
  harness.stop();
  server.heads.set("pool-readings", "1");
  const shown: Array<string | undefined> = [];
  const view = feed.watch({
    ...viewReads,
    refresh: () =>
      view
        .read(async () => {
          // The body reads the reading as it was when the body began.
          const reading = server.heads.get("pool-readings");
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          return reading;
        })
        .then((value) => void shown.push(value))
        .catch(() => undefined),
  });
  t.after(() => view.stop());
  await flush();
  server.handshake();
  await flush();
  for (let ms = 100; ms <= 5_000; ms += 100) {
    if (ms === 300) server.commit("pool-readings", "2");
    t.mock.timers.tick(100);
    await flush();
  }
  assert.deepEqual(
    shown,
    ["1", "2"],
    "shown with the heads before the move, then read again with it",
  );
});

test("a settling watch is not failed by hints on topics it does not follow that land while its head read is in flight", async (t) => {
  const { server, feed, watch: harness } = setup(t, ["session"]);
  harness.stop();
  server.heads.set("pool-readings", "1");
  server.state.currentLatency = 200;
  let shown = 0;
  const failed: unknown[] = [];
  const view = feed.watch({
    ...viewReads,
    refresh: () =>
      view
        .read(async () => {
          await new Promise((resolve) => setTimeout(resolve, 300));
        })
        .then(() => void shown++)
        .catch((error) => void failed.push(error)),
  });
  t.after(() => view.stop());
  await flush();
  server.handshake();
  await flush();
  // The pool serves requests all along: a usage hint every 100 ms, which the view does not follow.
  let usage = 1;
  for (let ms = 100; ms <= 3_000; ms += 100) {
    server.commit("pool-usage", String(++usage));
    t.mock.timers.tick(100);
    await flush();
  }
  assert.deepEqual(failed, [], "no attempt failed for usage it does not show");
  assert.equal(shown, 1, "it was shown from its first read and not read again");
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

type When = "never" | "during" | "after";
type Schedule = {
  readonly seed: number;
  /** `flip`: a manager whose role changes, both ways, on some member changes. */
  readonly role: "manager" | "member" | "flip";
  /**
   * `mixed`: every kind of move, latency and failure; `usage` and `readings` move one topic only;
   * `failing`: one member change, after which every usage read fails, and nothing else moves.
   */
  readonly kind: "mixed" | "usage" | "readings" | "failing";
  /** When the page is hidden for 3 s: never, while hints run, or just after they stop. */
  readonly hide: When;
  /** When the person picks another breakdown or range: never, while hints run, or after. */
  readonly breakdown: When;
  readonly switchTo: "breakdown" | "range";
};

/** The heads the fake pool's bodies carry, as they were when the body began. */
type Truth = Record<"members" | "accountHead" | "readings" | "usage" | "readAt" | "role", string>;
/** One panel as the page draws it: a value read under some heads, and whether it admits a failure. */
type Panel = {
  readonly value?: Partial<Truth>;
  readonly failed: boolean;
  /** A failure drawn for a read that gave no answer: it did not land, or the pool failed it. */
  readonly unread?: boolean;
  /** An error drawn that answers the read: the figures no longer apply. */
  readonly answered?: boolean;
};
const fieldsOf = {
  view: ["members", "accountHead", "readings"],
  usage: ["members", "accountHead", "usage"],
  capacity: ["members", "accountHead", "readings"],
} as const;
/**
 * How far behind the pool a panel may draw while hints run, unless it says it could not confirm:
 * a summary body of up to 4 s, the 15 s settle after it, then a member's summary and own-usage
 * bodies (4 s and 2 s) with their head reads. Members or accounts that move every few seconds
 * keep capacity aside until they pause; this bounds that too.
 */
const LAG = 28_000;

/**
 * One App-tab page load against the real feed and the real view and summary controllers, judged
 * on what the page draws (`poolShown`, `summaryShown`) at every tick and at the end.
 */
async function pageLoad(t: TestContext, schedule: Schedule) {
  const { server, feed, watch: harness, page } = setup(t, ["session"]);
  harness.stop();
  const random = seeded(schedule.seed);
  const between = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
  const mixed = schedule.kind === "mixed";
  for (const topic of ["membership", "apps", "pool-readings", "pool-samples", "pool-prices"])
    server.heads.set(topic, "1");
  let failing = mixed;
  server.state.currentFails = () => failing && random() < 0.04;
  /** Whether the person manages the pool now; a flip schedule changes it on some member moves. */
  let role: "manager" | "member" = schedule.role === "member" ? "member" : "manager";
  /** From the forced member change on, every usage read of a `failing` schedule fails. */
  let usageFails = false;
  const truth = (): Truth => ({
    members: server.heads.get("membership")!,
    accountHead: server.heads.get("accounts")!,
    readings: server.heads.get("pool-readings")!,
    usage: server.heads.get("pool-usage")!,
    readAt: String(Date.now()),
    role,
  });
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const counts = { home: 0, summary: 0, capacity: 0, personal: 0 };
  const fails = () => failing && random() < 0.04;
  /**
   * An error the pool sends back: one that only fails the read, one that answers it (the figures
   * no longer apply), or a code released after this tab's bundle, which answers it too.
   */
  const errors = [
    { ok: false, error: "backend_unavailable", message: "unavailable" },
    { ok: false, error: "not_found", message: "gone" },
    { ok: false, error: "released_after_this_tab_loaded", message: "new refusal" },
  ] as const;
  const answers = new Set<string>(["gone", "new refusal"]);
  const failure = () => errors[between(0, 2)]!;
  /** What each part's latest delivered body was: an answer, or a failure the pool sent back. */
  const lastOutcome: Record<string, "answer" | "failure" | "pending"> = {};
  const day = 86_400_000;
  let hides = 0;
  // GEN_TRACE=1 with GEN_SEED prints each body read and what the page draws.
  // Kept until the run ends: writing while it runs changes when its promises settle.
  const traced: string[] = [];
  const trace = (line: string) => {
    if (process.env.GEN_TRACE) traced.push(`TRACE ${Date.now() - START} ${schedule.role} ${line}`);
  };
  t.after(() => {
    if (traced.length) console.error(traced.join("\n"));
  });
  /**
   * Once armed, the page is hidden on one of the next few head reads, so the hide lands inside
   * some part's read: before its body, or between a member's summary and own-usage reads.
   */
  let hideIn: number | undefined;
  let hiddenAt = -1;
  const hide = () => {
    hideIn = undefined;
    hiddenAt = Date.now() - START;
    trace("hide");
    hides++;
    page.show(false);
  };
  server.state.currentLatency = () => {
    if (hideIn !== undefined && --hideIn <= 0) hide();
    return between(0, 6) * 50;
  };
  /** Each part's latest read start, and the read the pool last failed with that start. */
  const started: Record<string, number> = {};
  const failedRead: Record<string, { start: number; at: number }> = {};
  /** A read begun and not yet delivered has given no answer yet. */
  const begin = (part: string) => {
    lastOutcome[part] = "pending";
    return (started[part] = Date.now());
  };
  const answer = <T>(part: string, start: number, value: T) => {
    const error = value as { ok?: boolean; message?: string };
    const failed = error.ok === false && error.message === errors[0].message;
    if (failed) failedRead[part] = { start, at: Date.now() };
    lastOutcome[part] = failed ? "failure" : "answer";
    return value;
  };
  /** The real summary reads through `readWhileActive`: hiding the page aborts it. */
  const whileActive = async <T>(work: () => Promise<T>) => {
    if (!page.isActive()) throw new ChangeReadRetry("hidden");
    const hidAt = hides;
    const value = await work();
    if (hides !== hidAt || !page.isActive()) throw new ChangeReadRetry("hidden");
    return value;
  };
  const api = {
    changes: () => feed,
    view: async (options: { fresh?: boolean; saved?: boolean } = {}) => {
      if (options.saved) return { ok: false, error: "no_saved_view", message: "none" };
      counts.home++;
      const start = begin("view");
      const read = truth();
      trace(`view body ${JSON.stringify(read)}`);
      await sleep(between(5, 20) * 100);
      if (fails()) return answer("view", start, failure());
      return { ok: true, value: { accounts: [], reading: { source: "live" }, ...read } };
    },
    summary: async (input: { from: string; to: string }) => {
      let start = 0;
      // A body the hide aborted never reaches the page, so only a delivered one counts.
      const value = await whileActive(async () => {
        counts.summary++;
        start = begin("summary");
        const read = truth();
        trace(`summary body ${JSON.stringify(read)}`);
        await sleep(between(10, 40) * 100);
        if (usageFails || fails()) return usageFails ? errors[0] : failure();
        if (read.role === "member")
          return { ok: false, error: "unauthorized", message: "Managers only", ...read };
        return {
          ok: true,
          value: {
            from: input.from,
            to: input.to,
            days: String(Math.ceil((Date.parse(input.to) - Date.parse(input.from)) / day)),
            homeCapture: { completeHours: [], capturedAt: null },
            requestsByHour: [],
            ...read,
          },
        };
      });
      return answer("summary", start, value);
    },
    personalOverview: async () => {
      counts.personal++;
      const start = begin("personal");
      const read = truth();
      trace(`personal body ${JSON.stringify(read)}`);
      // Some own-usage reads land late, after whatever changed meanwhile.
      await sleep((random() < 0.2 ? between(20, 40) : between(5, 20)) * 100);
      if (usageFails || fails())
        return answer("personal", start, usageFails ? errors[0] : failure());
      return { ok: true, value: read };
    },
    capacity: async (days: number, now: number) => {
      counts.capacity++;
      const start = begin("capacity");
      const read = truth();
      trace(`capacity body ${JSON.stringify(read)}`);
      await sleep(between(2, 10) * 100);
      // The pool's own rules: managers only, and a time no older than five minutes.
      if (read.role === "member")
        return answer("capacity", start, {
          ok: false,
          error: "unauthorized",
          message: "Only a pool manager can read capacity history.",
        });
      if (now > Number(read.readAt) || now < Number(read.readAt) - 5 * 60_000)
        return answer("capacity", start, {
          ok: false,
          error: "invalid_query",
          message: "Use the current overview read time.",
        });
      if (fails()) return answer("capacity", start, failure());
      return answer("capacity", start, {
        ok: true,
        value: { to: now, points: [], days: String(days), ...read },
      });
    },
  } as unknown as PoolApi;
  const red: string[] = [];
  const once = new Set<string>();
  const flag = (kind: string, line: string) => {
    if (once.has(kind)) return;
    once.add(kind);
    red.push(`${kind} ${line}`);
  };
  let view: PoolState = initialPoolState;
  let parts: SummaryParts = noParts;
  let reading: object | undefined;
  /** What the page draws now, through the one function that decides it. */
  const shownNow = () => summaryShown(query, parts, reading);
  const okValue = (value: unknown) => {
    const result = value as { ok?: boolean; value?: Partial<Truth> } | undefined;
    return result?.ok === true ? result.value : undefined;
  };
  const authorityOf = (value: Partial<Truth> | undefined) =>
    value && `members ${value.members}, accounts ${value.accountHead}`;
  /** What capacity must agree with to stand beside usage: members, accounts and range. */
  const besideOf = (value: (Partial<Truth> & { days?: string }) | undefined) =>
    value && `${authorityOf(value)}, ${value.days} days`;
  const views = poolViewController(api, (update) => {
    view = update(view);
  });
  const summaries = summaryController({
    range: defaultRange,
    now: () => Date.now(),
    setParts: (next) => {
      parts = next;
      const value = shownNow().state;
      // COHERENCE: capacity is never drawn beside usage read under other members or accounts.
      const capacity = authorityOf(okValue(value?.capacity));
      const beside = authorityOf(okValue(value?.personal) ?? okValue(value?.summary));
      if (capacity !== undefined && beside !== undefined && capacity !== beside)
        flag(
          "COHERENCE",
          `${Date.now() - START} ms: capacity under ${capacity}, usage under ${beside}`,
        );
      // Nor for another range than the usage beside it.
      const days = (okValue(value?.capacity) as { days?: string } | undefined)?.days;
      const usageDays = (okValue(value?.summary) as { days?: string } | undefined)?.days;
      if (days !== undefined && usageDays !== undefined && days !== usageDays)
        flag(
          "COHERENCE range",
          `${Date.now() - START} ms: capacity for ${days} days beside ${usageDays}`,
        );
    },
    setReading: (update) => {
      reading = typeof update === "function" ? update(reading) : update;
    },
  });
  let query: SummaryQuery = { api, key: rangeKey(defaultRange), by: "provider" };
  const stopView = views.start();
  let stopSummary = summaries.start(query);
  t.after(() => {
    stopView();
    stopSummary();
  });
  /** What the page draws now; a member's page draws their own usage and no capacity. */
  const screen = (): Record<string, Panel> => {
    const pool = poolShown(view);
    const usage = shownNow();
    // The "couldn't confirm" line speaks for what is drawn; a panel with nothing drawn says it
    // could not be read itself.
    const banner = usage.failed !== undefined;
    const panel = (result: unknown, failedBeside = false): Panel => {
      const value = okValue(result);
      const error = result as { ok?: boolean; message?: string } | undefined;
      return {
        value,
        failed: value !== undefined ? banner : result !== undefined || failedBeside,
        // Any error but the pool's answer means the read gave no answer.
        unread: error?.ok === false && !answers.has(error.message ?? ""),
        answered: error?.ok === false && answers.has(error.message ?? ""),
      };
    };
    const drawn: Record<string, Panel> = {
      view: {
        value: pool.view as Partial<Truth> | undefined,
        failed: pool.error !== undefined,
        answered: answers.has(pool.error ?? ""),
      },
    };
    if (usage.member) drawn.usage = panel(usage.state?.personal);
    else {
      drawn.usage = panel(usage.state?.summary);
      // Without the pool view the capacity panel has no rows: it says why, or waits.
      drawn.capacity =
        pool.view === undefined
          ? { failed: pool.error !== undefined }
          : panel(usage.state?.capacity);
    }
    return drawn;
  };
  const settle = async () => {
    for (let index = 0; index < 50; index++) await new Promise((resolve) => setImmediate(resolve));
  };
  await settle();
  const headsBefore = server.state.currentReads;
  server.handshake();
  await settle();
  const painted = () => {
    const drawn = screen();
    return Object.values(drawn).every((panel) => panel.value !== undefined);
  };
  let headsAtPaint: number | undefined;
  const active = 20_000;
  const quiet = 25_000;
  const odds =
    schedule.kind === "usage"
      ? { readings: 0, usage: 0.5, membership: 0, accounts: 0 }
      : schedule.kind === "readings"
        ? { readings: 0.5, usage: 0, membership: 0, accounts: 0 }
        : schedule.kind === "failing"
          ? { readings: 0, usage: 0, membership: 0, accounts: 0 }
          : {
              readings: random() * 0.6,
              usage: random() * 0.6,
              membership: schedule.role === "flip" ? 0.03 : 0.015,
              accounts: 0.01,
            };
  /** Events each bound below is counted from. */
  const events = { authority: 0, switches: 0 };
  let readsAtFailure: { summary: number; capacity: number } | undefined;
  /** The newest answer drawn under each layout, by when its read began. */
  const layoutAt = { manager: -Infinity, member: -Infinity };
  let lastLayout: "manager" | "member" | undefined;
  const at = (when: When, during: [number, number], after: [number, number]) =>
    when === "never"
      ? -1
      : when === "during"
        ? between(...during) * 100
        : active + between(...after) * 100;
  const hideAt = at(schedule.hide, [20, 150], [1, 30]);
  const switchAt = at(schedule.breakdown, [30, 180], [1, 15]);
  const firstEvent = Math.min(...[hideAt, switchAt].filter((ms) => ms > 0), Infinity);
  /** The pool's heads at each 100 ms tick, to judge what a panel draws against. */
  const history: Truth[] = [truth()];
  const shown = new Set<string>();
  const blankSince = new Map<string, number>();
  /** When an error that answers a part was first drawn, and for which query. */
  const answeredAt = new Map<string, { at: number; query: SummaryQuery }>();
  /** The members and accounts of the capacity last drawn. */
  let capacityUnder: string | undefined;
  const judge = (ms: number, lag: number) => {
    const behind = history[Math.max(0, Math.floor((ms - lag) / 100))]!;
    const drawn = screen();
    const usageUnder = besideOf(drawn.usage?.value);
    const usageParts = schedule.role === "manager" ? ["summary"] : ["summary", "personal"];
    // ROLE: once an answer under one role is drawn, no answer read before it under the other
    // role is drawn again, in whatever order they land.
    const usageNow = shownNow();
    const summaryAt = Number((usageNow.state?.summary as { readAt?: string } | undefined)?.readAt);
    const layout = usageNow.member ? "member" : "manager";
    const other = usageNow.member ? "manager" : "member";
    // A change of layout draws another usage panel; until it is read it may wait.
    if (usageNow.state !== undefined && layout !== lastLayout) {
      shown.delete("usage");
      blankSince.delete("usage");
      lastLayout = layout;
    }
    if (!Number.isNaN(summaryAt)) {
      if (summaryAt < layoutAt[other])
        flag(
          "ROLE",
          `at ${ms} ms: the ${layout} page from a read at ${summaryAt - START} ms, after the ${other} page from ${layoutAt[other] - START} ms`,
        );
      layoutAt[layout] = Math.max(layoutAt[layout], summaryAt);
      const ownAt = Number(
        (okValue(usageNow.state?.personal) as { readAt?: string } | undefined)?.readAt,
      );
      if (usageNow.member && ownAt < layoutAt.manager)
        flag("ROLE", `at ${ms} ms: own usage read at ${ownAt - START} ms, before the manager page`);
    }
    for (const [name, panel] of Object.entries(drawn)) {
      // MARKED: a part drawn from figures whose latest read the pool failed, with no newer read
      // of it begun, says it could not confirm them.
      const readsOf = name === "usage" ? usageParts : name === "capacity" ? ["capacity"] : ["view"];
      for (const part of readsOf) {
        const failure = failedRead[part];
        if (
          failure !== undefined &&
          failure.start >= (started[part] ?? 0) &&
          // The feed's head read after the body, and a retry's before it, come first.
          Date.now() >= failure.at + 700 &&
          panel.value !== undefined &&
          !panel.failed
        )
          flag(
            `MARKED ${name}`,
            `at ${ms} ms: the ${part} read failed at ${failure.at - START} ms and nothing says so`,
          );
      }
      // A drawn value never gives way to a read that gave no answer: it stays, marked as not
      // confirmed. Capacity stepped aside for usage under other members or accounts has nothing
      // to keep.
      const asideOk = name === "capacity" && usageUnder !== capacityUnder;
      if (shown.has(name) && panel.unread && !asideOk)
        flag(`LIVENESS ${name} lost`, `at ${ms} ms: a failure replaced what was drawn`);
      // ANSWERED: once an error that answers a part is drawn for a query, no figure of that part
      // read before it is drawn for that query again.
      if (panel.answered && panel.value !== undefined)
        flag(`ANSWERED ${name}`, `at ${ms} ms: figures drawn beside an error that answers them`);
      if (panel.answered && !answeredAt.has(name)) answeredAt.set(name, { at: Date.now(), query });
      const answer = answeredAt.get(name);
      if (panel.value !== undefined && answer !== undefined) {
        if (Number(panel.value.readAt) >= answer.at) answeredAt.delete(name);
        else if (answer.query === query)
          flag(
            `ANSWERED ${name}`,
            `at ${ms} ms: figures read at ${Number(panel.value.readAt) - START} ms drawn after an answering error at ${answer.at - START} ms`,
          );
      }
      if (panel.failed) {
        blankSince.delete(name);
        continue;
      }
      if (panel.value === undefined) {
        // A panel that drew a value never falls back to its skeleton; capacity alone steps
        // aside, while the usage beside it is under other members or accounts than it was.
        if (shown.has(name) && !asideOk)
          flag(`LIVENESS ${name} blank`, `at ${ms} ms after it was drawn`);
        const since = blankSince.get(name) ?? ms;
        blankSince.set(name, since);
        if (ms - since >= lag)
          flag(`LIVENESS ${name} blank`, `from ${since} ms to ${ms} ms with no message`);
        continue;
      }
      shown.add(name);
      blankSince.delete(name);
      if (name === "capacity") capacityUnder = besideOf(panel.value);
      for (const field of fieldsOf[name as keyof typeof fieldsOf])
        if (Number(panel.value[field]) < Number(behind[field]))
          flag(
            `LIVENESS ${name} stale`,
            `at ${ms} ms: ${field} ${panel.value[field]}, the pool had ${behind[field]} ${lag} ms before`,
          );
    }
  };
  for (let ms = 100; ms <= active + quiet; ms += 100) {
    const open = server.streamOpen();
    if (ms <= active) {
      if (random() < odds.readings)
        server.commit("pool-readings", String(Number(truth().readings) + 1), open);
      if (random() < odds.usage)
        server.commit("pool-usage", String(Number(truth().usage) + 1), open);
      const forced = schedule.kind === "failing" && ms === 5_000;
      if (forced || random() < odds.membership) {
        events.authority++;
        if (schedule.role === "flip" && random() < 0.6)
          role = role === "manager" ? "member" : "manager";
        if (forced) {
          usageFails = true;
          readsAtFailure = { summary: counts.summary, capacity: counts.capacity };
        }
        server.commit("membership", String(Number(truth().members) + 1), open);
      }
      if (random() < odds.accounts) {
        events.authority++;
        server.commit("accounts", String(Number(truth().accountHead) + 1), open);
      }
    } else failing = false;
    history.push(truth());
    if (ms === hideAt) hideIn = between(1, 4);
    // With no head read soon after, the page is hidden between reads.
    if (ms === hideAt + 5_000 && hideIn !== undefined) hide();
    if (ms % 5_000 === 0 && server.streamOpen()) server.heartbeat();
    if (!page.isActive() && Date.now() - START >= hiddenAt + 3_000) {
      trace("show");
      page.show(true);
      await settle();
      server.handshake();
    }
    if (ms === switchAt) {
      events.switches++;
      stopSummary();
      if (schedule.switchTo === "range") {
        const month = { kind: "days", days: 30 } as const;
        summaries.choose(month);
        query = { ...query, key: rangeKey(month) };
      } else query = { ...query, by: "model" };
      stopSummary = summaries.start(query);
    }
    t.mock.timers.tick(100);
    await settle();
    if (headsAtPaint === undefined && ms < firstEvent && painted())
      headsAtPaint = server.state.currentReads - headsBefore;
    // Nobody sees a hidden page; the reads it parked start again once it is shown.
    const hidden = hiddenAt >= 0 && ms < hiddenAt + 3_000 + LAG;
    if (page.isActive()) judge(ms, LAG + (hidden ? 3_000 : 0));
  }
  // Once hints stop, every panel draws the latest, or says it could not.
  judge(active + quiet, 0);
  const end = shownNow();
  // CLEARED: with every part's latest read answered, no line says one could not be confirmed.
  if (
    end.failed !== undefined &&
    Object.values(lastOutcome).every((outcome) => outcome === "answer")
  )
    flag("CLEARED", `"${end.failed}" still drawn with every latest read answered`);
  // UPDATING: nothing is in flight 25 s after the last hint, so nothing says "Updating…".
  if (end.updating) flag("UPDATING", "still updating 25 s after the last hint");
  return { red, counts, headsAtPaint, firstEvent, events, readsAtFailure, hides };
}

const schedules: Schedule[] = [];
const whens = ["never", "during", "after"] as const;
// GEN_SEED=<n> runs that seed alone, every role, to look at a red schedule again.
const only = process.env.GEN_SEED === undefined ? undefined : Number(process.env.GEN_SEED);
for (let seed = only ?? 1; schedules.length < (only === undefined ? 240 : 3); seed++)
  for (const role of ["manager", "member", "flip"] as const)
    schedules.push({
      seed,
      role,
      kind:
        seed % 6 === 0
          ? "usage"
          : seed % 6 === 3
            ? "readings"
            : seed % 6 === 5
              ? "failing"
              : "mixed",
      hide: whens[Math.floor(seed / 6) % 3]!,
      breakdown: whens[Math.floor(seed / 18) % 3]!,
      switchTo: Math.floor(seed / 2) % 2 === 0 ? "breakdown" : "range",
    });

// Six tests of 40 schedules, each well inside a test's time limit.
const chunk = 40;
for (let start = 0; start < schedules.length; start += chunk) {
  const part = schedules.slice(start, start + chunk);
  const name = `${start / chunk + 1} of ${Math.ceil(schedules.length / chunk)}`;
  test(`generated page loads ${name}: coherence, liveness and bounds hold over every schedule`, async (t) => {
    const red: string[] = [];
    let schedulesRed = 0;
    for (const schedule of part) {
      await t.test(
        `seed ${schedule.seed} ${schedule.role} ${schedule.kind} hide ${schedule.hide} ${schedule.switchTo} ${schedule.breakdown}`,
        async (run) => {
          const load = await pageLoad(run, schedule);
          const where = `seed ${schedule.seed} (${schedule.role}, ${schedule.kind}, hide ${schedule.hide}, ${schedule.switchTo} ${schedule.breakdown})`;
          const lines = [...load.red];
          // BOUND: traffic on topics a part does not follow costs it no read.
          if (schedule.kind === "usage" && load.counts.home !== 1)
            lines.push(`BOUND view read Home ${load.counts.home} times under usage only`);
          // A new breakdown reads the summary once more; a read the page's hiding parked, once.
          const summaries =
            1 + (schedule.breakdown === "never" ? 0 : 1) + (schedule.hide === "never" ? 0 : 1);
          if (schedule.kind === "readings" && load.counts.summary > summaries)
            lines.push(`BOUND summary read ${load.counts.summary} times under readings only`);
          // Capacity follows usage and readings, but at most once per settle (15 s at the latest).
          const { counts, events, hides } = load;
          if (
            (schedule.kind === "usage" || schedule.kind === "readings") &&
            counts.capacity > 6 + events.switches
          )
            lines.push(`BOUND capacity read ${counts.capacity} times`);
          // A member's page draws no capacity, so it reads none.
          if (schedule.role === "member" && counts.capacity !== 0)
            lines.push(`BOUND a member read capacity ${counts.capacity} times`);
          // After a member change, usage that keeps failing is read at most twice (the change and
          // one catch-up), capacity likewise, plus once per hide.
          if (load.readsAtFailure !== undefined) {
            const summary = counts.summary - load.readsAtFailure.summary;
            const capacity = counts.capacity - load.readsAtFailure.capacity;
            if (summary > 2 + hides || capacity > 2 + hides)
              lines.push(
                `BOUND ${summary} summary and ${capacity} capacity reads after one member change while usage fails`,
              );
          }
          // Every schedule: per member or account change, two reads of each; per usage or readings
          // settle (at most one per 2 s of hints), one; per switch or hide, two; three reconfirms.
          const settles = 10;
          const reads = 1 + 2 * events.authority + 2 * events.switches + 2 * hides + 3;
          if (counts.summary > reads + settles || counts.capacity > reads + 2 * settles)
            lines.push(
              `BOUND ${counts.summary} summary and ${counts.capacity} capacity reads for ${events.authority} member or account changes`,
            );
          // Before paint: one shared head read and an after-read for the view and the summary, then
          // capacity's own pair once the summary says manager, or a member's own usage's pair.
          const paintBound = 5;
          if (
            (schedule.kind === "usage" || schedule.kind === "readings") &&
            schedule.role !== "flip" &&
            load.headsAtPaint !== undefined &&
            load.headsAtPaint > paintBound
          )
            lines.push(
              `BOUND ${load.headsAtPaint} head reads before paint, more than ${paintBound}`,
            );
          if (lines.length) schedulesRed++;
          for (const line of lines) red.push(`${where} ${line}`);
        },
      );
    }
    if (process.env.GEN_DUMP) console.error("GEN-RED\n" + red.join("\n"));
    assert.deepEqual(red.slice(0, 10), [], `${schedulesRed} of ${part.length} schedules red`);
  });
}

/**
 * One open App tab for ten minutes with nobody using the pool: collection moves readings every
 * 60 s, and Home's captures move usage every 150 s unless `quiet`. The fake pool keeps its own
 * capacity rules: managers only, at a time no older than five minutes. Counts each body read and
 * what capacity drew at the end; `GEN_IDLE=1` prints them.
 */
async function idleTab(t: TestContext, role: "manager" | "member", quiet = false) {
  const { server, feed, watch: harness } = setup(t, ["session"]);
  harness.stop();
  for (const topic of ["membership", "apps", "pool-readings", "pool-samples", "pool-prices"])
    server.heads.set(topic, "1");
  const counts = { view: 0, summary: 0, personal: 0, capacity: 0 };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const api = {
    changes: () => feed,
    view: async (options: { saved?: boolean } = {}) => {
      if (options.saved) return { ok: false, error: "no_saved_view", message: "none" };
      counts.view++;
      await sleep(1_000);
      return { ok: true, value: { accounts: [], reading: { source: "live" } } };
    },
    summary: async (input: { from: string; to: string }) => {
      counts.summary++;
      await sleep(2_000);
      if (role === "member") return { ok: false, error: "unauthorized", message: "Managers only" };
      return {
        ok: true,
        value: {
          ...input,
          homeCapture: { completeHours: [], capturedAt: null },
          requestsByHour: [],
        },
      };
    },
    personalOverview: async () => {
      counts.personal++;
      await sleep(1_000);
      return { ok: true, value: {} };
    },
    capacity: async (_days: number, to: number) => {
      counts.capacity++;
      const asked = Date.now();
      await sleep(500);
      if (role === "member")
        return {
          ok: false,
          error: "unauthorized",
          message: "Only a pool manager can read capacity.",
        };
      if (to > asked || to < asked - 5 * 60_000)
        return {
          ok: false,
          error: "invalid_query",
          message: "Use the current overview read time.",
        };
      return { ok: true, value: { to, points: [] } };
    },
  } as unknown as PoolApi;
  const views = poolViewController(api, () => {});
  let parts: SummaryParts = noParts;
  const summaries = summaryController({
    range: defaultRange,
    now: () => Date.now(),
    setParts: (next) => {
      parts = next;
    },
    setReading: () => {},
  });
  const query: SummaryQuery = { api, key: rangeKey(defaultRange), by: "provider" };
  const stopView = views.start();
  const stopSummary = summaries.start(query);
  t.after(() => {
    stopView();
    stopSummary();
  });
  await flush();
  server.handshake();
  await flush();
  // Ten minutes of moves, then 30 s for the last one's read.
  for (let second = 1; second <= 630; second++) {
    if (!quiet && second <= 600 && second % 150 === 0)
      server.commit("pool-usage", String(Number(server.heads.get("pool-usage")) + 1));
    if (second <= 600 && second % 60 === 0)
      server.commit("pool-readings", String(Number(server.heads.get("pool-readings")) + 1));
    if (second % 15 === 0) server.heartbeat();
    t.mock.timers.tick(1_000);
    await flush();
  }
  const capacity = summaryShown(query, parts, undefined).state?.capacity;
  if (process.env.GEN_IDLE)
    console.error(`IDLE ${role}${quiet ? " quiet" : ""} ${JSON.stringify(counts)}`);
  return { counts, capacity };
}

test("an open App tab reads the summary once per usage change, and the view and capacity once per readings change", async (t) => {
  for (const role of ["manager", "member"] as const) {
    await t.test(role, async (run) => {
      const { counts } = await idleTab(run, role);
      // The first load reads each part once; then four usage moves and ten readings moves.
      assert.equal(counts.view, 1 + 10, "the view follows readings, never usage");
      assert.equal(counts.summary, 1 + 4, "one summary read per usage move");
      if (role === "member") {
        assert.equal(counts.personal, 1 + 4);
        assert.equal(counts.capacity, 0, "a member's page draws no capacity and reads none");
      }
      // Capacity follows both, with at most one catch-up beside the summary per usage move.
      else assert.ok(counts.capacity <= 1 + 10 + 4 + 4, `capacity read ${counts.capacity} times`);
    });
  }
});

test("on a pool nobody uses, capacity stays drawn: past four minutes a readings move reads the page again", async (t) => {
  const { counts, capacity } = await idleTab(t, "manager", true);
  assert.equal(capacity?.ok, true, "never refused for asking at an old time");
  // Ten readings moves: capacity alone while the last load is under four minutes old, otherwise
  // the whole page, which starts a new four minutes.
  assert.ok(counts.summary <= 1 + 3, `summary read ${counts.summary} times`);
  assert.ok(counts.capacity <= 1 + 10, `capacity read ${counts.capacity} times`);
});
