import assert from "node:assert/strict";
import { test } from "node:test";
import { Clock, Deferred, Effect, Fiber, type Schema } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { StorageError } from "@executor-js/sdk/core";
import { makePoolViewCache } from "../../.upstream/apps/hosted/server/src/implementation/pool-view-cache.ts";
import { makeChangeJournal } from "../../.upstream/apps/hosted/server/src/implementation/change-revisions.ts";
import { fixture, key } from "./account-change-fixture.ts";
import { UiFailed, UiVersionChanged } from "../../.upstream/packages/apps/src/contracts/ui.ts";

test("unchanged real journal heads skip source work; saved source and permission writes invalidate it", () =>
  fixture(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const journal = makeChangeJournal(sql);
      const guard = journal
        .current("organization:team-a", [key("accounts"), key("apps"), key("membership")])
        .pipe(Effect.map((revisions) => ({ revisions })));
      const cache = makePoolViewCache();
      let calls = 0;
      let inspect = true;
      const read = Effect.sync((): Schema.Json => {
        calls++;
        return inspect ? { label: "Provider", windows: [5] } : { windows: [] };
      });
      const load = () => cache("viewer-a/session-a/pool-a", guard, read);
      assert.deepEqual(yield* load(), { label: "Provider", windows: [5] });
      for (let i = 0; i < 12; i++)
        assert.deepEqual(yield* load(), { label: "Provider", windows: [5] });
      assert.equal(calls, 1);
      yield* sql`update executor_accounts set label='Source renamed' where id='acc_a'`;
      yield* load();
      assert.equal(calls, 2);
      inspect = false;
      yield* sql`update member set role='admin' where id='member-a'`;
      assert.deepEqual(yield* load(), { windows: [] });
      assert.equal(calls, 3);
      assert.deepEqual(yield* cache("other-viewer", guard, read), { windows: [] });
      assert.equal(calls, 4);
    }),
  ));

test("a failed guard drops cached data and answers from one uncached read, never from the cache", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const cache = makePoolViewCache();
      let unreadable = false,
        calls = 0;
      const guard = Effect.suspend(() =>
        unreadable ? Effect.fail("heads unreadable") : Effect.succeed({ revisions: [] }),
      );
      const read = Effect.sync(() => ({ windows: [++calls] }));
      const load = () =>
        cache("caller", guard, read).pipe(
          Effect.result,
          Effect.map((result) => (result._tag === "Success" ? result.success : result.failure)),
        );
      assert.deepEqual(yield* load(), { windows: [1] });
      assert.deepEqual(yield* load(), { windows: [1] }, "equal heads reuse the stored result");
      unreadable = true;
      assert.deepEqual(yield* load(), { windows: [2] }, "the stored result is not served");
      assert.deepEqual(yield* load(), { windows: [3] }, "each request without heads reads again");
      unreadable = false;
      assert.deepEqual(yield* load(), { windows: [4] }, "nothing read without heads was stored");
      assert.deepEqual(yield* load(), { windows: [4] }, "reuse resumes once heads are readable");
      assert.equal(calls, 4);
    }),
  ));

test("a write during a fill preserves an authoritative refusal instead of publishing the old allowance", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const cache = makePoolViewCache();
      let revision = "1";
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const guard = Effect.sync(() => ({
        revisions: [{ topic: "accounts", resource: "*", revision }],
      }));
      let reads = 0;
      const read = Effect.gen(function* () {
        if (++reads > 1) return yield* new StorageError();
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        return { windows: [1] };
      });
      const fiber = yield* cache("caller", guard, read).pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(started);
      revision = "2";
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(fiber);
      assert.equal(result._tag, "Failure");
      assert.equal(reads, 2, "the fallback read retains the authority fence");
    }),
  ));

test("an expired pre-read snapshot is refused even when the head did not change", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const cache = makePoolViewCache();
      let expiry = Date.now() + 60_000;
      let calls = 0;
      const guard = Effect.sync(() => ({ revisions: [], validUntil: expiry }));
      const read = Effect.sync(() => {
        calls++;
        return { windows: [1] };
      });
      yield* cache("caller", guard, read);
      expiry = 0;
      assert.equal((yield* Effect.result(cache("caller", guard, read)))._tag, "Failure");
      assert.equal(calls, 1);
    }),
  ));

test("the source freshness deadline invalidates an unchanged revision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const cache = makePoolViewCache();
      const guard = Effect.succeed({ revisions: [] });
      let calls = 0;
      const read = Effect.sync(() => {
        calls++;
        return { staleAt: "1970-01-01T00:00:01.000Z", windows: [calls] };
      });
      yield* cache("caller", guard, read);
      yield* cache("caller", guard, read);
      assert.equal(calls, 1);
      yield* TestClock.adjust(1001);
      assert.deepEqual(yield* cache("caller", guard, read), {
        staleAt: "1970-01-01T00:00:01.000Z",
        windows: [2],
      });
    }).pipe(Effect.provide(TestClock.layer())),
  ));

for (const homeDeadline of [undefined, 900_000]) {
  test(`an observedAt-only report expires from a warm cache with ${homeDeadline === undefined ? "no" : "a later"} Home deadline`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cache = makePoolViewCache();
        const guard = Effect.succeed({ revisions: [], validUntil: homeDeadline });
        const result = {
          observedAt: "1970-01-01T00:00:00.000Z",
          observation: { offering: "subscription", windows: [], balances: [] },
        };
        const view = (freshness: string) => ({ reports: [{ result, freshness }] });
        let calls = 0;
        const read = Effect.gen(function* () {
          calls++;
          const now = yield* Clock.currentTimeMillis;
          return view(now < 300_000 ? "fresh" : "stale");
        });
        const load = () => cache("caller", guard, read);
        assert.deepEqual(yield* load(), view("fresh"));
        yield* TestClock.adjust(299_999);
        assert.deepEqual(yield* load(), view("fresh"));
        assert.equal(calls, 1, "the request immediately before expiry is a warm hit");
        yield* TestClock.adjust(1);
        assert.deepEqual(yield* load(), view("stale"));
        assert.equal(calls, 2, "the source is read again at its default freshness cutoff");
        yield* TestClock.adjust(1);
        assert.deepEqual(yield* load(), view("stale"));
        assert.equal(calls, 2, "a safely stale result is reusable with unchanged heads");
      }).pipe(Effect.provide(TestClock.layer())),
    ));

  test(`a fill crossing the source cutoff cannot cache a fresh report with ${homeDeadline === undefined ? "no" : "a later"} Home deadline`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cache = makePoolViewCache();
        const guard = Effect.succeed({ revisions: [], validUntil: homeDeadline });
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const result = {
          observedAt: "1970-01-01T00:00:00.000Z",
          observation: { offering: "subscription", windows: [], balances: [] },
        };
        const view = (freshness: string) => ({ reports: [{ result, freshness }] });
        let calls = 0;
        const read = Effect.gen(function* () {
          calls++;
          const now = yield* Clock.currentTimeMillis;
          const snapshot = view(now < 300_000 ? "fresh" : "stale");
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          return snapshot;
        });
        const load = () => cache("caller", guard, read);
        yield* TestClock.adjust(299_999);
        const fill = yield* load().pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust(2);
        yield* Deferred.succeed(release, undefined);
        assert.deepEqual(yield* Fiber.join(fill), view("fresh"));
        assert.deepEqual(yield* load(), view("stale"));
        assert.deepEqual(yield* load(), view("stale"));
        assert.equal(calls, 2, "the expired fill is discarded and its stale replacement is reused");
      }).pipe(Effect.provide(TestClock.layer())),
    ));
}

test("overlapping unchanged requests share one source fill", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const cache = makePoolViewCache();
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let calls = 0;
      const read = Effect.gen(function* () {
        calls++;
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        return { windows: [1] };
      });
      const work = Effect.forEach(
        [1, 2, 3],
        () => cache("caller", Effect.succeed({ revisions: [] }), read),
        { concurrency: "unbounded" },
      );
      const fiber = yield* work.pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* Fiber.join(fiber)).length, 3);
      assert.equal(calls, 1);
    }),
  ));

test("a temporary source failure is retried without a revision write", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const cache = makePoolViewCache();
      let calls = 0;
      const guard = Effect.succeed({ revisions: [] });
      const read = Effect.sync(() => (++calls === 1 ? { ok: false } : { ok: true }));
      assert.deepEqual(yield* cache("caller", guard, read), { ok: false });
      assert.deepEqual(yield* cache("caller", guard, read), { ok: true });
      yield* cache("caller", guard, read);
      assert.equal(calls, 2);
    }),
  ));

test("an app without a pool registration executes normally without contacting Home heads", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const cache = makePoolViewCache();
      let reads = 0;
      let guards = 0;
      // A failing guard would still end in a read, so the contact itself is counted.
      const guard = Effect.sync(() => {
        guards++;
        return { revisions: [] };
      });
      const load = () =>
        cache(
          "lookalike",
          guard,
          Effect.sync(() => ({ count: ++reads })),
          Effect.succeed(false),
        );
      assert.deepEqual(yield* load(), { count: 1 });
      assert.deepEqual(yield* load(), { count: 2 });
      assert.equal(guards, 0, "Home was never asked for heads");
    }),
  ));

for (const eligible of [false, true]) {
  for (const error of [new UiFailed({ reason: "account_required" }), new UiVersionChanged()]) {
    test(`a ${eligible ? "cacheable" : "non-pool"} read preserves ${error._tag} recovery`, () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const cache = makePoolViewCache();
          const failure = yield* cache(
            "caller",
            Effect.succeed({ revisions: [] }),
            Effect.fail(error),
            Effect.succeed(eligible),
          ).pipe(Effect.flip);
          assert.equal(failure, error);
        }),
      ));
  }
}

test("a fill during which only the pool's readings or usage moved answers once, uncached; any other move reads again", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const cache = makePoolViewCache();
      let readings = 1;
      let accounts = 1;
      let reads = 0;
      let moveDuringRead: "readings" | "accounts" | undefined = "readings";
      const guard = Effect.sync(() => ({
        revisions: [
          { topic: "pool-readings", resource: "app_a", revision: String(readings) },
          { topic: "accounts", resource: "*", revision: String(accounts) },
        ],
      }));
      const read = Effect.sync(() => {
        reads++;
        if (moveDuringRead === "readings") readings++;
        if (moveDuringRead === "accounts") accounts++;
        moveDuringRead = undefined;
        return { windows: [reads] };
      });
      assert.deepEqual(yield* cache("caller", guard, read), { windows: [1] });
      assert.equal(reads, 1, "a readings move during the fill does not read Home again");
      assert.deepEqual(
        yield* cache("caller", guard, read),
        { windows: [2] },
        "and nothing was stored",
      );
      assert.deepEqual(
        yield* cache("caller", guard, read),
        { windows: [2] },
        "a stable fill is reused",
      );
      readings++;
      moveDuringRead = "accounts";
      assert.deepEqual(yield* cache("caller", guard, read), { windows: [4] });
      assert.equal(
        reads,
        4,
        "an accounts move during the fill reads once more, so a changed grant decides",
      );
    }),
  ));

test("a fill during which only usage or samples moved answers once, uncached, but not past its deadline", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const cache = makePoolViewCache();
      const heads = { usage: 1, samples: 1, validUntil: undefined as number | undefined };
      let reads = 0;
      let during: (() => void) | undefined;
      const guard = Effect.sync(() => ({
        revisions: [
          { topic: "pool-usage", resource: "app_a", revision: String(heads.usage) },
          { topic: "pool-samples", resource: "app_a", revision: String(heads.samples) },
        ],
        ...(heads.validUntil === undefined ? {} : { validUntil: heads.validUntil }),
      }));
      const read = Effect.sync(() => {
        reads++;
        during?.();
        during = undefined;
        return { windows: [reads] };
      });
      during = () => heads.usage++;
      assert.deepEqual(yield* cache("caller", guard, read), { windows: [1] }, "usage moved: once");
      during = () => heads.samples++;
      assert.deepEqual(
        yield* cache("caller", guard, read),
        { windows: [2] },
        "samples moved: once",
      );
      // The heads' deadline passes during the fill: the value is not answered past it.
      heads.validUntil = (yield* Clock.currentTimeMillis) + 1;
      during = () => {
        heads.usage++;
        heads.validUntil = 0;
      };
      yield* cache("caller", guard, read).pipe(Effect.result);
      assert.equal(reads, 4, "a fill past its deadline reads once more");
    }),
  ));
