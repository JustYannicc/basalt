import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import test from "node:test";
import type { Attempt } from "./load-call.ts";
import type { JudgedCall } from "./load-classes.ts";
import { observedRestart, type ObserveWord } from "./load-observe.ts";
import { parseLoadShape } from "./load-shape.ts";
import {
  load,
  streamed,
  streamHeaders,
  streams,
  testClock,
  unavailable,
  type Answer,
} from "./test/load-fixtures.ts";

const [gone, kept, fresh] = ["boot-load-b111", "boot-load-a222", "boot-load-c333"];

/** An answer that moves the run's clock first, so each send starts and ends at its own time. */
const after = (clock: ReturnType<typeof testClock>, ms: number, answer: Answer): Answer =>
  Object.assign(
    (response: ServerResponse, path: string) => {
      clock.advance(ms);
      return answer(response, path);
    },
    { says: answer.says },
  );
/** A stream that began on `boot` and was cut after its first frame, as a killed runtime cuts it. */
const cut =
  (boot: string): Answer =>
  (response, path) => {
    response.writeHead(200, streamHeaders(boot));
    response.write(streams[path]!("OK")[0], () => response.socket?.end());
  };

test("kill_at empty or a time: the first non-pass still stops the run, with the same classes and lines", async () => {
  for (const kill of [undefined, () => Date.parse("2020-01-01T00:00:00Z")]) {
    const { run, seen, lines } = await load(
      [streamed(), streamed({ content: "NO" }), streamed()],
      10,
      testClock(),
      kill,
    );
    assert.equal(seen.length, 2, "no call starts after the failure, and nothing is resent");
    assert.deepEqual(
      run.calls.map((call) => call.classes),
      [[], ["failed"]],
    );
    assert.equal(run.verdict.firstFailure, 2);
    assert.equal(run.verdict.passed, false);
    assert.equal(run.verdict.observe, undefined);
    assert.ok(lines[0]!.startsWith("load status=failed calls=2 passes=1"));
    assert.ok(lines.some((line) => line.startsWith("load stopped_by call=2")));
    assert.ok(!lines.some((line) => line.startsWith("load observe")));
  }
});

test("observed, a restart served on one resend runs the whole length and has its own word", async () => {
  const clock = testClock();
  const { run, seen, lines } = await load(
    [
      after(clock, 10, streamed({ withBoot: kept })),
      after(clock, 10, cut(gone)),
      // The cut call's one resend, served by another runtime.
      after(clock, 10, streamed({ withBoot: kept })),
      after(clock, 10, streamed({ withBoot: fresh })),
      after(clock, 10, streamed({ withBoot: fresh })),
    ],
    4,
    clock,
    undefined,
    true,
  );
  assert.equal(seen.length, 5, "every call ran, and the cut one was sent once more");
  const [, cutCall] = run.calls;
  assert.equal(cutCall!.attempts.length, 1, "its own send only");
  assert.equal(cutCall!.resend?.passed, true);
  assert.equal(cutCall!.pass, false, "a cut call never becomes a pass");
  assert.equal(run.verdict.observe?.word, "restart_served");
  assert.equal(run.verdict.observe?.cut, 1);
  assert.equal(run.verdict.observe?.resendServed, 1);
  assert.equal(run.verdict.observe?.otherFailures, 0);
  assert.equal(run.verdict.observe?.startedAfter, 2);
  assert.equal(run.verdict.observe?.passedAfter, 2);
  assert.notEqual(run.verdict.observe?.newRuntimeAfterMs, undefined);
  assert.equal(run.verdict.counts.driver_missing, 0, "the resend is the driver's own send");
  assert.equal(
    run.verdict.restart,
    undefined,
    "the restart phase is not armed, so not passed either",
  );
  assert.equal(run.verdict.passed, true);
  assert.ok(lines[0]!.startsWith("load status=observe_restart_served calls=4"));
  assert.ok(lines.some((line) => line.startsWith("load observe verdict=restart_served ")));
});

test("observed, a failure that is no cut never passes, and a refused send is not retried quietly", async () => {
  const clock = testClock();
  const { run, seen, lines } = await load(
    [
      after(clock, 10, unavailable),
      // Its one resend, refused again.
      after(clock, 10, unavailable),
      after(clock, 10, streamed()),
    ],
    2,
    clock,
    undefined,
    true,
  );
  assert.equal(seen.length, 3, "the refused call, its one resend, then the next call");
  const [refused] = run.calls;
  assert.equal(refused!.attempts.length, 1, "no retry inside the call");
  assert.equal(refused!.resend?.status, 503);
  assert.equal(refused!.resend?.passed, false);
  assert.equal(run.verdict.observe?.word, "no_runtime_gone");
  assert.equal(run.verdict.observe?.otherFailures, 1);
  assert.equal(run.verdict.passed, false);
  assert.ok(lines[0]!.startsWith("load status=observe_no_runtime_gone"));
});

/** A judged call with one send on `boot`, from `start` to `end`. */
function call(
  number: number,
  boot: string | undefined,
  start: number,
  end: number,
  how: "ok" | "cut" | "refused" = "ok",
  resend?: { boot: string; ok: boolean },
): JudgedCall {
  const attempt = (at: number, until: number, on: string | undefined, ok: boolean): Attempt => ({
    attempt: 1,
    startedAt: at,
    endedAt: until,
    end: ok ? "complete" : how === "refused" ? "status" : "cut",
    status: how === "refused" && !ok ? 503 : 200,
    ...(on ? { boot: on } : {}),
    headersMs: 5,
    firstContentMs: 10,
    totalMs: until - at,
    ...(ok ? { verdict: { pass: true, reason: "" } } : {}),
    retryable: false,
  });
  const pass = how === "ok";
  return {
    call: number,
    worker: number,
    kind: "chat-short",
    traceId: `trace-${number}`,
    startedAt: start,
    endedAt: end,
    attempts: [attempt(start, end, boot, pass)],
    classes: pass ? [] : ["failed"],
    pass,
    ...(resend
      ? {
          resend: {
            ...attempt(end + 10, end + 400, resend.boot, resend.ok),
            attempt: 2,
            passed: resend.ok,
          },
        }
      : {}),
  };
}

const word = (calls: JudgedCall[]): ObserveWord => observedRestart(calls).word;

test("observed, each way a second failure could hide is a closed word of its own", () => {
  const before = call(1, kept, 0, 500);
  const replaced = call(9, fresh, 3_000, 3_500);
  const resent = { boot: kept, ok: true };
  // One runtime went: its streams cut within a second, each served on its resend.
  assert.equal(
    word([
      before,
      call(2, gone, 100, 1_000, "cut", resent),
      call(3, gone, 200, 1_400, "cut", resent),
      replaced,
    ]),
    "restart_served",
  );
  assert.equal(word([before, replaced]), "no_runtime_gone");
  assert.equal(
    word([
      before,
      call(2, gone, 100, 1_000, "cut", resent),
      call(3, fresh, 200, 1_200, "cut", resent),
      call(4, "boot-load-d444", 2_000, 2_500),
    ]),
    "more_than_one_runtime_gone",
  );
  assert.equal(
    word([
      before,
      call(2, gone, 100, 1_000, "cut", resent),
      call(3, gone, 200, 5_000, "cut", resent),
      replaced,
    ]),
    "cut_outside_window",
  );
  assert.equal(
    word([
      before,
      call(2, gone, 100, 1_000, "cut", resent),
      call(3, kept, 2_000, 2_400, "refused"),
      replaced,
    ]),
    "failure_off_gone_runtime",
  );
  assert.equal(
    word([before, call(2, gone, 100, 1_000, "cut", { boot: kept, ok: false }), replaced]),
    "resend_not_served",
  );
  assert.equal(
    word([before, call(2, gone, 100, 1_000, "cut"), replaced]),
    "resend_not_served",
    "a cut never resent is not served",
  );
  assert.equal(
    word([before, call(2, gone, 100, 1_000, "cut", resent), call(3, kept, 2_000, 2_400)]),
    "no_new_runtime",
  );
  // A runtime that cut a stream and then kept answering did not go.
  assert.equal(
    word([before, call(2, gone, 100, 1_000, "cut", resent), call(3, gone, 2_000, 2_400), replaced]),
    "no_runtime_gone",
  );
});

test("observed facts: what the gone runtime held, the calls after it, and the longest gap", () => {
  const resent = { boot: kept, ok: true };
  const facts = observedRestart([
    call(1, kept, 0, 500),
    call(2, gone, 100, 1_000, "cut", resent),
    call(3, gone, 200, 1_600, "cut", resent),
    call(4, fresh, 5_000, 5_200),
    call(5, fresh, 5_300, 5_900),
  ]);
  assert.equal(facts.firstCutAt, 1_000);
  assert.equal(facts.held, 2);
  assert.equal(facts.cut, 2);
  assert.equal(facts.cutSpanMs, 600);
  assert.equal(facts.resendServed, 2);
  assert.equal(facts.startedAfter, 2);
  assert.equal(facts.passedAfter, 2);
  assert.equal(facts.newRuntimeAfterMs, 4_005);
  // Served ends at 500, 1 400, 2 000, 5 200 and 5 900: the longest wait is 2 000 to 5 200.
  assert.equal(facts.longestGapMs, 3_200);
});

test("counted, a run with failures runs its whole length, prints its timeline and never passes", async () => {
  const clock = testClock();
  const shape = parseLoadShape(
    JSON.stringify({
      concurrency: 1,
      durationMinutes: 1,
      calls: 4,
      onNonPass: "count",
      mix: [{ shape: "chat", weight: 1 }],
    }),
  );
  const { run, seen, lines } = await load(
    [
      after(clock, 10, streamed()),
      after(clock, 10, streamed({ content: "NO" })),
      // A refusal the driver resends as it always does, then served.
      after(clock, 10, unavailable),
      after(clock, 10, streamed()),
      after(clock, 10, streamed()),
    ],
    shape,
    clock,
  );
  assert.equal(seen.length, 5, "every call ran, the refused one with its usual second send");
  assert.equal(run.calls.length, 4);
  assert.deepEqual(
    run.calls.map((call) => call.classes),
    [[], ["failed"], ["retried"], []],
  );
  assert.equal(run.verdict.counted?.retried, 1);
  assert.deepEqual(run.verdict.counted?.passedLaterBySends, { 2: 1 });
  assert.equal(run.verdict.passed, false, "a counted run never passes");
  assert.ok(lines[0]!.startsWith("load status=counted calls=4 passes=2"));
  assert.ok(
    lines.includes("load counted minute=0 started=4 passed=2 retried=1 delayed=0 failed=1"),
  );
  assert.ok(
    lines.some((line) => line.startsWith("load counted retried=1 passed_later_by_sends=2:1 ")),
  );
  assert.ok(
    lines.some((line) => line.startsWith("load shape ") && line.endsWith(" on_non_pass=count")),
  );
});

test("onNonPass takes only stop or count, exactly; stop is the default and prints nothing new", () => {
  for (const value of ["Count", "counts", "continue", "", null, true])
    assert.throws(
      () => parseLoadShape(JSON.stringify({ onNonPass: value })),
      /POOL_LOAD_SHAPE onNonPass must be stop or count/u,
      String(value),
    );
  assert.equal(parseLoadShape("{}").onNonPass, "stop");
  assert.equal(parseLoadShape('{"onNonPass":"stop"}').onNonPass, "stop");
  assert.equal(parseLoadShape('{"onNonPass":"count"}').onNonPass, "count");
});

test("counted, a run where every call passes still never passes, and observed with no restart is red", async () => {
  const counted = await load(
    [streamed()],
    parseLoadShape(
      JSON.stringify({
        concurrency: 1,
        durationMinutes: 1,
        calls: 3,
        onNonPass: "count",
        mix: [{ shape: "chat", weight: 1 }],
      }),
    ),
  );
  assert.equal(counted.run.verdict.passes, 3);
  assert.equal(counted.run.verdict.passed, false);
  assert.ok(counted.lines[0]!.startsWith("load status=counted calls=3 passes=3"));
  const observed = await load([streamed()], 3, testClock(), undefined, true);
  assert.equal(observed.run.verdict.observe?.word, "no_runtime_gone");
  assert.equal(observed.run.verdict.passed, false, "no restart seen is no restart served");
});
