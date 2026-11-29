import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  CodeHandover,
  codeHandoverDrainMs,
  codeHandoverHeader,
  decodeControllerCode,
  HandoverCount,
  handingOver,
  handoverRefusal,
  otherUpload,
  workerVersionOf,
  type WorkerVersion,
} from "./code-handover.ts";
import {
  controllerReplayDelayMs,
  controllerReplayWindowMs,
  fetchController,
  type ControllerHop,
} from "./controller-reset.ts";

const own = { candidate: "a".repeat(40), workerInput: "1".repeat(64) };
const next = { candidate: "b".repeat(40), workerInput: "2".repeat(64) };
const recordKey = "pool-code-handover-v1";
// Two uploads, the second later: what the platform's version metadata names.
const v1: WorkerVersion = {
  id: "11111111-1111-4111-8111-111111111111",
  timestamp: "2026-11-29T10:00:00.000Z",
};
const v2: WorkerVersion = {
  id: "22222222-2222-4222-8222-222222222222",
  timestamp: "2026-11-29T10:05:00.000Z",
};

function harness(
  context: TestContext,
  options: {
    record?: unknown;
    inFlight?: (elapsed: number) => number;
    busy?: (elapsed: number) => boolean;
    code?: typeof own;
    /** This instance's own version: v1 unless a test names another, or null for none. */
    version?: WorkerVersion | null;
    putFails?: boolean;
    /** Runs as the record is written, with the time since the harness started. */
    onPut?: (elapsed: number) => void;
    abortThrows?: boolean;
  } = {},
) {
  const info = context.mock.method(console, "info", () => {});
  const errors = context.mock.method(console, "error", () => {});
  const start = 1_000_000;
  let now = start;
  const stored = new Map<string, unknown>();
  if (options.record) stored.set(recordKey, options.record);
  let reads = 0;
  const deferred: Promise<unknown>[] = [];
  const aborted: string[] = [];
  const handover = new CodeHandover({
    own: options.code ?? own,
    ...(options.version === null ? {} : { version: options.version ?? v1 }),
    storage: {
      get: async (key) => {
        reads++;
        return stored.get(key);
      },
      put: async (key, value) => {
        if (options.putFails) throw new Error("storage overloaded");
        stored.set(key, value);
        options.onPut?.(now - start);
      },
    },
    inFlight: () => (options.inFlight ?? (() => 0))(now - start),
    ...(options.busy ? { busy: () => options.busy!(now - start) } : {}),
    abort: (reason) => {
      aborted.push(reason);
      if (options.abortThrows) throw new Error("abort threw");
    },
    defer: (work) => deferred.push(work),
    now: () => now,
    wait: async (milliseconds) => {
      now += milliseconds;
    },
  });
  return {
    handover,
    aborted,
    stored,
    reads: () => reads,
    settle: () => Promise.all(deferred),
    advance: (milliseconds: number) => (now += milliseconds),
    lines: () =>
      info.mock.calls
        .filter((call) => call.arguments[0] === "POOL_CODE_HANDOVER")
        .map((call) => call.arguments[1] as Record<string, unknown>),
    errors: () => errors.mock.calls.map((call) => call.arguments[0]),
  };
}

test("an adoption read naming this object's own code and upload changes nothing", async (context) => {
  const h = harness(context, { inFlight: () => 3 });
  h.handover.offer(own, v1);
  await h.settle();
  assert.equal(h.handover.draining, false);
  assert.deepEqual(h.aborted, []);
  assert.equal(h.stored.has(recordKey), false);
  assert.deepEqual(h.lines(), []);
});

test("a different code starts one drain, and the reads every 5 s during it start no second", async (context) => {
  const h = harness(context, { inFlight: (elapsed) => (elapsed < 12_000 ? 1 : 0) });
  h.handover.offer(next);
  h.handover.offer(next);
  await h.settle();
  h.handover.offer(next);
  await h.settle();
  assert.deepEqual(h.aborted, ["code handover"]);
  assert.equal(h.lines().length, 1);
});

test("the drain ends as soon as nothing is in flight: it records the handover and resets the object", async (context) => {
  const h = harness(context, { inFlight: (elapsed) => (elapsed < 3_000 ? 2 : 0) });
  h.handover.offer(next);
  await h.settle();
  assert.deepEqual(h.aborted, ["code handover"]);
  assert.deepEqual(h.lines(), [
    {
      outcome: "handing_over",
      reason: "drained",
      inFlightAtStart: 2,
      remaining: 0,
      busy: false,
      startedAt: 1_000_000,
      waitedMs: 3_000,
      from: own,
      to: next,
      fromVersion: v1.id,
      toVersion: null,
    },
  ]);
  assert.deepEqual(h.stored.get(recordKey), {
    from: own,
    to: next,
    at: 1_000_000,
    fromVersion: v1.id,
  });
});

test("with nothing in flight the handover is immediate", async (context) => {
  const h = harness(context);
  h.handover.offer(next);
  await h.settle();
  assert.deepEqual(h.aborted, ["code handover"]);
  assert.equal(h.lines()[0]!.waitedMs, 0);
});

test("a stream still in flight at the bound is cut: the object resets at the bound", async (context) => {
  const h = harness(context, { inFlight: () => 1 });
  h.handover.offer(next);
  await h.settle();
  assert.deepEqual(h.aborted, ["code handover"]);
  const [line] = h.lines();
  assert.equal(line!.reason, "bound");
  assert.equal(line!.remaining, 1);
  assert.equal(line!.waitedMs, codeHandoverDrainMs);
  assert.ok(codeHandoverDrainMs < 300_000, "inside the platform's own reset");
});

test("new model calls are refused while it drains, and the refusal ends by itself if no reset comes", async (context) => {
  const h = harness(context, { inFlight: (elapsed) => (elapsed < 2_000 ? 1 : 0) });
  h.handover.offer(next);
  await h.settle();
  // The test's reset changes nothing, as a reset that never comes would.
  assert.equal(h.handover.draining, true);
  const refusal = handoverRefusal(
    new Request("https://pool.example/v1/messages", { method: "POST" }),
  );
  assert.equal(refusal.status, 503);
  assert.equal(refusal.headers.get("Retry-After"), "1");
  assert.equal(refusal.headers.get(codeHandoverHeader), "draining");
  assert.equal(handingOver(refusal), true);
  // Counted from the reset call, not from the drain's start: a missing reset costs 5 s of refusals.
  h.advance(4_999);
  assert.equal(h.handover.draining, true);
  h.advance(1);
  assert.equal(h.handover.draining, false);
});

test("a new instance still on the old code finds the recent record and does not drain again", async (context) => {
  const h = harness(context, {
    inFlight: () => 1,
    record: { from: own, to: next, at: 1_000_000 - 60_000, fromVersion: v1.id, toVersion: v2.id },
  });
  h.handover.offer(next, v2);
  await h.settle();
  assert.equal(h.handover.draining, false);
  assert.deepEqual(h.aborted, []);
  assert.deepEqual(h.lines(), [
    { outcome: "waiting_for_platform", from: own, to: next, fromVersion: v1.id, toVersion: v2.id },
  ]);
  // The adoption reads every 5 s until the platform resets it read and log nothing more.
  for (let read = 0; read < 3; read++) h.handover.offer(next, v2);
  await h.settle();
  assert.equal(h.reads(), 1);
  assert.equal(h.lines().length, 1);
});

test("a handover record past its expiry no longer counts", async (context) => {
  const h = harness(context, { record: { from: own, to: next, at: 1_000_000 - 16 * 60_000 } });
  h.handover.offer(next);
  await h.settle();
  assert.deepEqual(h.aborted, ["code handover"]);
});

test("after the reset the new code's object admits at once, with no person involved", async (context) => {
  const h = harness(context, {
    code: next,
    version: v2,
    inFlight: () => 1,
    record: { from: own, to: next, at: 1_000_000 - 1_000, fromVersion: v1.id, toVersion: v2.id },
  });
  h.handover.offer(next, v2);
  await h.settle();
  assert.equal(h.handover.draining, false);
  assert.deepEqual(h.aborted, []);
});

test("a later upload of the same code drains once, as a code change does", async (context) => {
  // A cell-image release changes the Worker's bindings only: its sources, so its code, stay equal.
  const h = harness(context, { inFlight: (elapsed) => (elapsed < 1_000 ? 1 : 0) });
  h.handover.offer(own, v2);
  h.handover.offer(own, v2);
  await h.settle();
  assert.deepEqual(h.aborted, ["code handover"]);
  assert.equal(h.lines().length, 1);
  assert.deepEqual(h.stored.get(recordKey), {
    from: own,
    to: own,
    at: 1_000_000,
    fromVersion: v1.id,
    toVersion: v2.id,
  });
});

test("an unknown version on either side drains: two absent ids are never one upload", async (context) => {
  const unknownOwn = harness(context, { version: null });
  unknownOwn.handover.offer(own, v1);
  await unknownOwn.settle();
  assert.deepEqual(unknownOwn.aborted, ["code handover"]);
  const unknownCaller = harness(context);
  unknownCaller.handover.offer(own);
  await unknownCaller.settle();
  assert.deepEqual(unknownCaller.aborted, ["code handover"]);
  const neither = harness(context, { version: null });
  neither.handover.offer(own);
  await neither.settle();
  assert.deepEqual(neither.aborted, ["code handover"]);
  // Once recorded, the same unknown handover read again waits for the platform instead.
  const after = harness(context, {
    version: null,
    record: { from: own, to: own, at: 1_000_000 - 1_000 },
  });
  after.handover.offer(own);
  await after.settle();
  assert.deepEqual(after.aborted, []);
});

test("case 1: reads for the release's upload during a rollout start one drain, to it, and never back", async (context) => {
  // Only the release's own upload passes the signed read (deployment-readiness.test.ts), so every
  // offer names it; the old entrypoint's reads never reach this object.
  const h = harness(context, { inFlight: (elapsed) => (elapsed < 1_000 ? 1 : 0) });
  for (let read = 0; read < 6; read++) h.handover.offer(own, v2);
  await h.settle();
  assert.deepEqual(h.aborted, ["code handover"]);
  // The platform still serves the reset object the old upload: it finds the record and waits.
  const lagging = harness(context, { record: h.stored.get(recordKey), inFlight: () => 1 });
  for (let read = 0; read < 6; read++) lagging.handover.offer(own, v2);
  await lagging.settle();
  assert.deepEqual(lagging.aborted, []);
  assert.equal(lagging.lines().at(-1)?.outcome, "waiting_for_platform");
  // Once on the release's upload, its reads change nothing.
  const landed = harness(context, { version: v2, record: h.stored.get(recordKey) });
  landed.handover.offer(own, v2);
  await landed.settle();
  assert.deepEqual(landed.aborted, []);
  assert.deepEqual(landed.lines(), []);
});

test("case 2: a release that uploads nothing reads the controller's own upload, and nothing drains", async (context) => {
  const h = harness(context, { inFlight: () => 3 });
  for (let read = 0; read < 3; read++) h.handover.offer(own, v1);
  await h.settle();
  assert.deepEqual(h.aborted, []);
  assert.equal(h.reads(), 0);
});

test("case 3: a rollback drains once to its upload, whether a new upload of older code or an old upload re-activated", async (context) => {
  // The release before handed over from v1 to v2 a minute ago, and the controller runs v2.
  const forward = {
    from: own,
    to: own,
    at: 1_000_000 - 60_000,
    fromVersion: v1.id,
    toVersion: v2.id,
  };
  // The platform re-activates v1: an older id, and the release's record must not hold it on v2.
  const reactivated = harness(context, { version: v2, record: forward });
  reactivated.handover.offer(own, v1);
  await reactivated.settle();
  assert.deepEqual(reactivated.aborted, ["code handover"]);
  assert.deepEqual(reactivated.stored.get(recordKey), {
    from: own,
    to: own,
    at: 1_000_000,
    fromVersion: v2.id,
    toVersion: v1.id,
  });
  // A new upload of the older code: other code and a new id.
  const v3 = { id: "33333333-3333-4333-8333-333333333333", timestamp: "2026-11-29T10:10:00.000Z" };
  const reuploaded = harness(context, { code: next, version: v2, record: forward });
  reuploaded.handover.offer(own, v3);
  await reuploaded.settle();
  assert.deepEqual(reuploaded.aborted, ["code handover"]);
  // Afterwards, on the rollback's upload, nothing more drains.
  const after = harness(context, { version: v1, record: reactivated.stored.get(recordKey) });
  after.handover.offer(own, v1);
  await after.settle();
  assert.deepEqual(after.aborted, []);
});

test("case 4: the record holds only the same handover from the same upload, and only for fifteen minutes", async (context) => {
  const handedOver = { from: own, to: own, fromVersion: v1.id, toVersion: v2.id };
  // Restarted in the middle of its drain: nothing is recorded until the drain ends, so a new
  // instance drains again rather than wait while admitting calls the platform's reset would cut.
  let recordedDuringDrain: boolean | undefined;
  const midDrain: ReturnType<typeof harness> = harness(context, {
    busy: (elapsed) => {
      if (elapsed === 1_000) recordedDuringDrain = midDrain.stored.has(recordKey);
      return elapsed < 2_000;
    },
  });
  midDrain.handover.offer(own, v2);
  await midDrain.settle();
  assert.equal(recordedDuringDrain, false, "the record was written before the drain ended");
  assert.deepEqual(midDrain.aborted, ["code handover"]);
  // Restarted after its drain ended, still on v1: it finds the record and waits for the platform.
  const restarted = harness(context, { record: { ...handedOver, at: 1_000_000 - 30_000 } });
  restarted.handover.offer(own, v2);
  await restarted.settle();
  assert.deepEqual(restarted.aborted, []);
  // Past fifteen minutes the record no longer counts: still on v1, it drains to v2 again.
  const expired = harness(context, { record: { ...handedOver, at: 1_000_000 - 15 * 60_000 } });
  expired.handover.offer(own, v2);
  await expired.settle();
  assert.deepEqual(expired.aborted, ["code handover"]);
  // A record of another target never holds a handover to a newer release's upload.
  const v3 = { id: "33333333-3333-4333-8333-333333333333", timestamp: "2026-11-29T10:10:00.000Z" };
  const newer = harness(context, { record: { ...handedOver, at: 1_000_000 - 30_000 } });
  newer.handover.offer(own, v3);
  await newer.settle();
  assert.deepEqual(newer.aborted, ["code handover"]);
});

test("any other upload is another upload, and an unknown one always is", () => {
  const sameTime = { id: "33333333-3333-4333-8333-333333333333", timestamp: v1.timestamp };
  assert.equal(otherUpload(v1, v1), false);
  assert.equal(otherUpload(v2, v1), true);
  assert.equal(otherUpload(v1, v2), true);
  assert.equal(otherUpload(sameTime, v1), true);
  assert.equal(otherUpload(undefined, v1), true);
  assert.equal(otherUpload(v1, undefined), true);
  assert.equal(otherUpload(undefined, undefined), true);
});

test("only a well-formed version is read from the binding or the adoption read", () => {
  assert.deepEqual(workerVersionOf({ ...v1, tag: "" }), v1);
  for (const value of [
    undefined,
    null,
    {},
    { id: v1.id },
    { id: v1.id, timestamp: "yesterday" },
    { id: "not a version id!", timestamp: v1.timestamp },
  ])
    assert.equal(workerVersionOf(value), undefined);
});

test("an alarm pass, Home pass or handoff still running holds the reset until it ends", async (context) => {
  const h = harness(context, { busy: (elapsed) => elapsed < 3_000 });
  h.handover.offer(next);
  await h.settle();
  assert.deepEqual(h.aborted, ["code handover"]);
  const [line] = h.lines();
  assert.equal(line!.reason, "drained");
  assert.equal(line!.busy, false);
  assert.equal(line!.waitedMs, 3_000);
});

test("work still running at the bound is cut like a stream, and the line says so", async (context) => {
  const h = harness(context, { busy: () => true });
  h.handover.offer(next);
  await h.settle();
  assert.deepEqual(h.aborted, ["code handover"]);
  const [line] = h.lines();
  assert.equal(line!.reason, "bound");
  assert.equal(line!.busy, true);
  assert.equal(line!.remaining, 0);
});

test("object work that starts while the record is written holds the reset until it ends", async (context) => {
  // An alarm pass starts just as the drain's record is written, and runs for a second.
  let workFrom: number | undefined;
  const h = harness(context, {
    onPut: (elapsed) => {
      workFrom ??= elapsed;
    },
    busy: (elapsed) => workFrom !== undefined && elapsed < workFrom + 1_000,
  });
  h.handover.offer(next);
  await h.settle();
  assert.deepEqual(h.aborted, ["code handover"]);
  const [line] = h.lines();
  assert.equal(line!.reason, "drained");
  assert.ok(
    Number(line!.waitedMs) >= 1_000,
    "the reset came before the work started during the write ended",
  );
});

test("a record that cannot be written does not stop the handover", async (context) => {
  const h = harness(context, { putFails: true });
  h.handover.offer(next);
  await h.settle();
  assert.deepEqual(h.aborted, ["code handover"]);
  assert.equal(h.lines()[0]!.outcome, "handing_over");
  assert.deepEqual(h.errors(), ["POOL_CODE_HANDOVER_RECORD_PENDING"]);
});

test("a reset call that throws leaves only the short refusal window", async (context) => {
  const h = harness(context, { abortThrows: true });
  h.handover.offer(next);
  await h.settle();
  assert.deepEqual(h.aborted, ["code handover"]);
  assert.equal(h.handover.draining, true);
  h.advance(5_000);
  assert.equal(h.handover.draining, false);
});

test("a count that fails mid-drain clears the drain instead of refusing until it expires", async (context) => {
  const h = harness(context, {
    inFlight: (elapsed) => {
      if (elapsed >= 1_000) throw new Error("count unavailable");
      return 1;
    },
  });
  h.handover.offer(next);
  await assert.rejects(h.settle(), /count unavailable/);
  assert.equal(h.handover.draining, false);
  assert.deepEqual(h.aborted, []);
});

/** A body the test ends, errors or leaves open. */
function heldBody() {
  let control!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      control = controller;
    },
  });
  return { body, control };
}
const modelRequest = (headers: Record<string, string> = {}) =>
  new Request("https://pool.example/v1/responses", { method: "POST", headers });

test("a finite model call is counted from admission until its body is fully read", async () => {
  const count = new HandoverCount();
  const held = heldBody();
  let resolve!: (response: Response) => void;
  const answered = count.track(modelRequest(), () => new Promise((done) => (resolve = done)));
  assert.equal(count.active, 1, "counted before the call is answered");
  resolve(new Response(held.body));
  const reader = (await answered).body!.getReader();
  held.control.enqueue(new TextEncoder().encode("tick"));
  assert.equal((await reader.read()).done, false);
  assert.equal(count.active, 1, "an open stream keeps the call counted");
  held.control.close();
  assert.equal((await reader.read()).done, true);
  assert.equal(count.active, 0);
});

test("a cancelled, failed or refused call is no longer counted", async () => {
  const count = new HandoverCount();
  const cancelled = heldBody();
  const first = await count.track(modelRequest(), async () => new Response(cancelled.body));
  await first.body!.cancel("client left");
  assert.equal(count.active, 0);

  const failing = heldBody();
  const second = await count.track(modelRequest(), async () => new Response(failing.body));
  failing.control.error(new Error("upstream reset"));
  await assert.rejects(second.body!.getReader().read(), /upstream reset/);
  assert.equal(count.active, 0);

  await assert.rejects(
    count.track(modelRequest(), async () => {
      throw new Error("refused");
    }),
    /refused/,
  );
  assert.throws(() =>
    count.track(modelRequest(), () => {
      throw new Error("thrown at once");
    }),
  );
  await count.track(modelRequest(), async () => new Response(null, { status: 204 }));
  assert.equal(count.active, 0);
});

test("a caller that leaves without reading its answer is no longer counted", async () => {
  const count = new HandoverCount();
  const caller = new AbortController();
  const held = heldBody();
  await count.track(
    new Request("https://pool.example/v1/responses", { method: "POST", signal: caller.signal }),
    async () => new Response(held.body),
  );
  assert.equal(count.active, 1);
  caller.abort();
  assert.equal(count.active, 0);
});

test("a model socket is not counted, so an open socket never holds a drain", async () => {
  const count = new HandoverCount();
  let started = false;
  await count.track(
    new Request("https://pool.example/v1/responses", { headers: { Upgrade: "websocket" } }),
    async () => {
      started = true;
      assert.equal(count.active, 0);
      return new Response(null, { status: 200 });
    },
  );
  assert.equal(started, true);
  assert.equal(count.active, 0);
});

test("only a controller code is read from the adoption call", () => {
  assert.deepEqual(decodeControllerCode(next), next);
  assert.equal(decodeControllerCode(undefined), undefined);
  assert.equal(decodeControllerCode({ candidate: "b".repeat(40) }), undefined);
  assert.equal(decodeControllerCode("handover"), undefined);
});

/** A controller that refuses while it hands over until `endsAt`, then answers as the new instance. */
function handingOverHop(context: TestContext, endsAt: number, afterAbort?: () => never) {
  context.mock.method(console, "info", () => {});
  context.mock.method(console, "error", () => {});
  const start = 2_000_000;
  let now = start;
  const sends: { at: number; body: string }[] = [];
  let thrown = false;
  const hop: ControllerHop = {
    controller: () => ({
      fetch: async (request) => {
        const at = now - start;
        sends.push({ at, body: await request.text() });
        if (at < endsAt) return handoverRefusal(request);
        if (afterAbort && !thrown) {
          thrown = true;
          afterAbort();
        }
        return Response.json({ id: "message" });
      },
    }),
    env: { SENTRY_DSN: "https://fixture_public_key@o123.ingest.de.sentry.io/456" },
    defer: () => {},
    now: () => now,
    wait: async (milliseconds) => {
      now += milliseconds;
    },
  };
  return { hop, sends, advance: (milliseconds: number) => (now += milliseconds) };
}

const body = JSON.stringify({
  model: "claude-opus-5-5",
  messages: [{ role: "user", content: "hi" }],
});
const call = () =>
  new Request("https://pool.example/v1/messages", {
    method: "POST",
    headers: { "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body,
  });

test("a model call that arrives 19 s before the drain ends succeeds and its caller sees nothing", async (context) => {
  const h = handingOverHop(context, 19_000);
  const response = await fetchController(call(), h.hop);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id: "message" });
  assert.equal(h.sends.length, 20, "the first send, then one each second");
  assert.deepEqual(new Set(h.sends.map((send) => send.body)), new Set([body]));
  assert.equal(h.sends.at(-1)!.at, 19_000);
});

test("a call that waits past 20 s gets the retryable 503, and its retry succeeds", async (context) => {
  const h = handingOverHop(context, 25_000);
  const first = await fetchController(call(), h.hop);
  assert.equal(first.status, 503);
  assert.equal(first.headers.get("Retry-After"), "1");
  assert.ok(h.sends.at(-1)!.at <= controllerReplayWindowMs, "never sent past the replay window");
  // The client follows Retry-After.
  h.advance(6_000);
  const retried = await fetchController(call(), h.hop);
  assert.equal(retried.status, 200);
});

test("a re-send that meets the old instance resetting is followed by the next one", async (context) => {
  const h = handingOverHop(context, 3_000, () => {
    throw Object.assign(
      new Error(
        "Connection closed: this Durable Object instance is no longer active. Reconnect or retry the request.",
      ),
      { retryable: true },
    );
  });
  const response = await fetchController(call(), h.hop);
  assert.equal(response.status, 200);
  assert.equal(h.sends.at(-1)!.at, 3_000 + controllerReplayDelayMs);
});

test("a re-send that fails for another reason returns the retryable refusal the caller holds", async (context) => {
  const h = handingOverHop(context, 3_000, () => {
    throw new Error("Durable Object is overloaded");
  });
  const response = await fetchController(call(), h.hop);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "1");
  assert.equal(handingOver(response), true);
});

test("a call that is not replayable gets the handover's retryable 503 at once", async (context) => {
  const h = handingOverHop(context, 60_000);
  const response = await fetchController(
    new Request("https://pool.example/v1/videos", { method: "POST", body: "{}" }),
    h.hop,
  );
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "1");
  assert.equal(h.sends.length, 1);
});
