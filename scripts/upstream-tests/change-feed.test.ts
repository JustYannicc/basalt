import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { makeChangeFeed } from "../../.upstream/packages/apps/src/browser/change-feed.ts";
import { viewReads } from "../../apps/pool/ui/view-reads.ts";
import { capacityReads, summaryReads, versionOf } from "../../apps/pool/ui/summary-snapshot.ts";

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
    currentLatency: 0,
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
    if (state.currentLatency > 0)
      await new Promise((resolve) => setTimeout(resolve, state.currentLatency));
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
