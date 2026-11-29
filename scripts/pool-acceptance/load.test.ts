import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JudgedCall } from "./load-classes.ts";
import { ioLagLimitMs, verdictOf } from "./load-classes.ts";
import { runLoadFromEnvironment } from "./load-entry.ts";
import { summaryLines } from "./load.ts";
import {
  boot,
  chatOnly,
  device,
  deviceEnv,
  go,
  load,
  stage,
  streamed,
  streams,
  testClock,
  unavailable,
} from "./test/load-fixtures.ts";
import { callBody, judgesUnstreamed } from "./load-verdict.mjs";
import { defaultMix, kindRotation, parseLoadShape, workerStartMs } from "./load-shape.ts";

const { parse } = createRequire(new URL("../architecture/package.json", import.meta.url))(
  "yaml",
) as { parse: (text: string) => unknown };

test("a call that passed only on its second send is retried, not a pass, and both sends are kept", async () => {
  const { run, seen } = await load([unavailable, streamed()], 1);
  const [call] = run.calls;
  assert.deepEqual(call!.classes, ["retried"]);
  assert.equal(call!.pass, false);
  assert.equal(run.verdict.passed, false);
  assert.equal(run.verdict.counts.retried, 1);
  const [first, second] = call!.attempts;
  assert.equal(first!.status, 503);
  assert.equal(first!.retryAfterMs, 1_000);
  assert.equal(first!.retryable, true);
  assert.equal(first!.boot, boot);
  assert.match(first!.requestId ?? "", /^[0-9a-f-]{36}$/u);
  assert.equal(second!.status, 200);
  assert.equal(second!.verdict?.pass, true);
  // Both sends name one trace for the log join; each carries its own fresh device assertion.
  const traces = seen.map((request) => request.traceparent?.split("-")[1]);
  assert.deepEqual(traces, [call!.traceId, call!.traceId]);
  assert.ok(seen.every((request) => request.assertion));
  assert.notEqual(seen[0]!.assertion, seen[1]!.assertion);
});

test("a clean answer whose content came more than 30 s past its profile is delayed, not a pass", async () => {
  const clock = testClock();
  const { run } = await load(
    [streamed({ beforeFirstByte: () => clock.advance(31_000) })],
    1,
    clock,
  );
  assert.deepEqual(run.calls[0]!.classes, ["delayed"]);
  assert.equal(run.calls[0]!.attempts[0]!.verdict?.pass, true);
  assert.ok(run.calls[0]!.attempts[0]!.firstContentMs! > 30_200);
  assert.equal(run.verdict.passed, false);
});

test("a clean answer without the pool's boot is missing its boot, not a pass", async () => {
  const { run } = await load([streamed({ withBoot: false })], 1);
  assert.deepEqual(run.calls[0]!.classes, ["missing_boot"]);
  assert.equal(run.calls[0]!.attempts[0]!.verdict?.pass, true);
  assert.equal(run.verdict.passed, false);
});

test("the first call that is not a pass stops the run", async () => {
  const { run, seen, lines } = await load(
    [streamed(), streamed({ content: "NO" }), streamed()],
    10,
  );
  assert.equal(seen.length, 2, "no call starts after the failure");
  assert.deepEqual(
    run.calls.map((call) => call.classes),
    [[], ["failed"]],
  );
  assert.equal(run.verdict.firstFailure, 2);
  assert.ok(
    lines.some(
      (line) =>
        line.startsWith("load stopped_by call=2") && line.endsWith("reason=content_not_exact"),
    ),
  );
});

test("the load mode refuses before any credential or call without a GO or outside the test pool", async () => {
  const pool = await stage([streamed()]);
  try {
    for (const [env, refusal] of [
      [{ ...deviceEnv }, /go input matching/u],
      [{ ...deviceEnv, POOL_LOAD_GO: "go" }, /go input matching/u],
      // Each of the test device's user, owner and organization must be the acceptance identity.
      ...(["user", "owner", "organization"] as const).map(
        (field) =>
          [
            {
              POOL_ACCEPTANCE_TEST_DEVICE: JSON.stringify({
                ...device,
                [field]: "person-load-51ad",
              }),
              POOL_APP_SIGNING_KEY: deviceEnv.POOL_APP_SIGNING_KEY,
              POOL_LOAD_GO: go,
              ...pool.witnessEnv,
            },
            /only through the test pool/u,
          ] as const,
      ),
      // The acceptance identity on a pool that is no pool app's id: the old acceptance-<run> name.
      [
        {
          POOL_ACCEPTANCE_TEST_DEVICE: JSON.stringify({ ...device, pool: "acceptance-run-7" }),
          POOL_APP_SIGNING_KEY: deviceEnv.POOL_APP_SIGNING_KEY,
          POOL_LOAD_GO: go,
          ...pool.witnessEnv,
        },
        /only through the test pool/u,
      ],
      // The release's device is never read for a load, so it alone is refused by the test secret.
      [
        {
          POOL_ACCEPTANCE_DEVICE: JSON.stringify(device),
          POOL_APP_SIGNING_KEY: deviceEnv.POOL_APP_SIGNING_KEY,
          POOL_LOAD_GO: go,
          ...pool.witnessEnv,
        },
        /POOL_ACCEPTANCE_TEST_DEVICE: unset/u,
      ],
      // The mock's record is the run's second witness: no run starts on the driver's clock alone.
      [{ ...deviceEnv, POOL_LOAD_GO: go }, /POOL_LOAD_WITNESS_ORIGIN and POOL_LOAD_WITNESS_KEY/u],
      [
        { ...deviceEnv, ...pool.witnessEnv, POOL_LOAD_GO: go, POOL_LOAD_WITNESS_KEY: "" },
        /POOL_LOAD_WITNESS_ORIGIN and POOL_LOAD_WITNESS_KEY/u,
      ],
      [
        {
          ...deviceEnv,
          ...pool.witnessEnv,
          POOL_LOAD_GO: go,
          POOL_LOAD_WITNESS_ORIGIN: "http://mock.example",
        },
        /https origin with no path/u,
      ],
      [{ ...deviceEnv, POOL_LOAD_GO: go, POOL_LOAD_SHAPE: '{"calls":0}' }, /calls/u],
    ] as const)
      await assert.rejects(
        runLoadFromEnvironment(env, pool.client, () => {}),
        refusal,
      );
    assert.equal(pool.seen.length, 0);
  } finally {
    pool.close();
  }
});

test("a clean run across the three protocols passes and keeps ids out of its public lines", async () => {
  const pool = await stage([streamed()]);
  const directory = await mkdtemp(join(tmpdir(), "pool-load-"));
  const logged: string[] = [];
  try {
    const passed = await runLoadFromEnvironment(
      {
        ...deviceEnv,
        ...pool.witnessEnv,
        POOL_LOAD_GO: go,
        // A dispatch's empty input arms no kill.
        POOL_LOAD_KILL_AT: "",
        POOL_LOAD_OUTPUT_DIRECTORY: directory,
        POOL_LOAD_SHAPE: JSON.stringify({
          concurrency: 2,
          calls: 6,
          mix: ["chat", "responses", "messages"].map((shape) => ({ shape, weight: 1 })),
        }),
      },
      pool.client,
      (line) => logged.push(line),
    );
    assert.equal(passed, true);
    assert.deepEqual(pool.seen.map((request) => request.path).sort(), [
      "/v1/chat/completions",
      "/v1/chat/completions",
      "/v1/messages",
      "/v1/messages",
      "/v1/responses",
      "/v1/responses",
    ]);
    const calls = (await readFile(join(directory, "calls.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 6);
    assert.ok(
      calls.every(
        (call) =>
          call.pass &&
          call.attempts[0].boot === "runtime-1" &&
          call.attempts[0].firstContentMs >= 0,
      ),
    );
    const summary = await readFile(join(directory, "summary.txt"), "utf8");
    assert.deepEqual(summary.trim().split("\n"), logged);
    assert.match(summary, /^load status=passed calls=6 passes=6 attempts=6$/mu);
    assert.match(summary, /^load boots distinct=1 answers=6$/mu);
    // One steady phase, served by one runtime, named by number only.
    assert.match(summary, /^load phase=steady calls=6 runtimes=1 answers=6$/mu);
    assert.match(summary, /^load witness=read sends=6$/mu);
    const witness = (await readFile(join(directory, "witness.jsonl"), "utf8")).trim().split("\n");
    assert.equal(witness.length, 6);
    const judged = (await readFile(join(directory, "judged.jsonl"), "utf8")).trim().split("\n");
    assert.equal(judged.length, 6);
    assert.deepEqual(
      judged.map((text) => (JSON.parse(text) as { classes: unknown }).classes),
      Array(6).fill([]),
    );
    // Neither the mock's origin nor its key, the runtime's boot id or the test device's ids reach
    // a line or any file the run leaves.
    const files = await readdir(directory);
    assert.ok(files.length >= 5, files.join(", "));
    for (const secret of [
      pool.origin,
      new URL(pool.origin).host,
      pool.witnessEnv.POOL_LOAD_WITNESS_KEY,
      boot,
      device.computer,
      device.grant,
      device.pool,
    ]) {
      assert.ok(!logged.join("\n").includes(secret), "a witness secret in a logged line");
      for (const file of files)
        assert.ok(!(await readFile(join(directory, file), "utf8")).includes(secret), file);
    }
    assert.doesNotMatch(summary, /^load restart/mu);
    for (const id of [
      boot,
      ...calls.flatMap((call) => [call.traceId, call.attempts[0].requestId]),
      ...Object.values(device),
    ])
      assert.ok(!summary.includes(id), "an id in the public summary");
  } finally {
    pool.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the shape ramps in steps, rotates its mix by weight and carries each kind's model", () => {
  const shape = parseLoadShape(
    JSON.stringify({ concurrency: 110, ramp: { from: 5, step: 10, intervalSeconds: 120 } }),
  );
  assert.deepEqual(
    [0, 4, 5, 14, 15, 109].map((index) => workerStartMs(shape, index) / 60_000),
    [0, 0, 2, 2, 4, 22],
  );
  const next = kindRotation(defaultMix);
  const counts = new Map<string, number>();
  for (let index = 0; index < 75; index++) {
    const kind = next();
    counts.set(kind.name, (counts.get(kind.name) ?? 0) + 1);
  }
  assert.deepEqual(Object.fromEntries(counts), {
    "chat-short": 20,
    "responses-short": 20,
    "messages-short": 20,
    "chat-long": 5,
    "responses-long": 5,
    "messages-long": 5,
  });
  const [kind] = parseLoadShape(
    '{"mix":[{"shape":"messages","model":"emulated-slow","weight":1,"ttfbProfileMs":15000}]}',
  ).mix;
  assert.equal(callBody(kind!).model, "emulated-slow");
  assert.equal(kind!.ttfbProfileMs, 15_000);
  assert.throws(() => parseLoadShape('{"durationMinutes":121}'), /durationMinutes/u);
  // An unstreamed kind turns on with data alone, as soon as the emulated shapes judge one.
  const unstreamed = '{"mix":[{"shape":"chat","weight":1,"stream":false}]}';
  if (judgesUnstreamed) assert.equal(callBody(parseLoadShape(unstreamed).mix[0]!).stream, false);
  else assert.throws(() => parseLoadShape(unstreamed), /non-streamed/u);
});

test("the shape refuses a key it does not know at every level, and a null, before anything runs", () => {
  // A misspelt key would run as if it were absent: here, 165 workers back to back, not thinking.
  assert.throws(
    () => parseLoadShape('{"concurrency":165,"thinkSecond":5}'),
    /POOL_LOAD_SHAPE "thinkSecond" is not a field of the shape/u,
  );
  // A key from a newer sheet than this runner knows.
  assert.throws(
    () => parseLoadShape('{"concurrency":5,"rampDownSeconds":60}'),
    /POOL_LOAD_SHAPE "rampDownSeconds" is not a field of the shape/u,
  );
  assert.throws(
    () => parseLoadShape('{"ramp":{"from":1,"step":1,"intervalSeconds":60,"until":5}}'),
    /POOL_LOAD_SHAPE ramp\."until" is not a field of the shape/u,
  );
  assert.throws(
    () => parseLoadShape('{"mix":[{"shape":"chat","weight":1,"prompts":"long"}]}'),
    /POOL_LOAD_SHAPE mix\[0\]\."prompts" is not a field of the shape/u,
  );
  // A null is a value of the wrong type, never the default.
  for (const [json, field] of [
    ['{"concurrency":null}', "concurrency"],
    ['{"thinkSeconds":null}', "thinkSeconds"],
    ['{"durationMinutes":null}', "durationMinutes"],
    ['{"maxAttempts":null}', "maxAttempts"],
    ['{"attemptTimeoutSeconds":null}', "attemptTimeoutSeconds"],
    ['{"mix":null}', "mix"],
    ['{"mix":[{"shape":"chat","weight":1,"prompt":null}]}', "mix\\[0\\]\\.prompt"],
    ['{"mix":[{"shape":"chat","weight":1,"stream":null}]}', "mix\\[0\\]\\.stream"],
    ['{"mix":[{"shape":"chat","weight":1,"model":null}]}', "mix\\[0\\]\\.model"],
    ['{"mix":[{"shape":"chat","weight":1,"name":null}]}', "mix\\[0\\]\\.name"],
    ['{"mix":[{"shape":"chat","weight":1,"ttfbProfileMs":null}]}', "mix\\[0\\]\\.ttfbProfileMs"],
  ])
    assert.throws(
      () => parseLoadShape(json),
      new RegExp(`POOL_LOAD_SHAPE ${field} must be`, "u"),
      json,
    );
  // Wrong types and values out of range.
  for (const json of [
    '{"concurrency":"165"}',
    '{"concurrency":0}',
    '{"thinkSeconds":5.5}',
    '{"thinkSeconds":601}',
    '{"ramp":[]}',
    '{"ramp":{"from":1,"step":1,"intervalSeconds":"60"}}',
    '{"mix":{}}',
    '{"mix":[{"shape":"chat","weight":"1"}]}',
    '{"mix":[{"shape":"chat","weight":1,"stream":"yes"}]}',
  ])
    assert.throws(() => parseLoadShape(json), /POOL_LOAD_SHAPE .+ must be/u, json);
  // Every key the shape knows still parses, together.
  const shape = parseLoadShape(
    JSON.stringify({
      concurrency: 6,
      thinkSeconds: 5,
      durationMinutes: 2,
      calls: 10,
      ramp: { from: 2, step: 2, intervalSeconds: 30 },
      maxAttempts: 2,
      attemptTimeoutSeconds: 60,
      mix: [
        {
          shape: "chat",
          prompt: "long",
          stream: true,
          model: "emulated-chat",
          name: "chat-long",
          weight: 3,
          ttfbProfileMs: 300,
        },
      ],
    }),
  );
  assert.deepEqual(
    [shape.concurrency, shape.thinkMs, shape.calls, shape.ramp?.intervalMs, shape.mix[0]?.weight],
    [6, 5_000, 10, 30_000, 3],
  );
});

test("an answer the pass rule reads as an error fails its call, stops the run and still leaves every artifact", async () => {
  // The shapes read a frame that is not a JSON object, such as `data: null`, as an error event.
  const frames = streams["/v1/chat/completions"]!("OK");
  frames.splice(1, 0, "data: null\n\n");
  const pool = await stage([streamed({ body: frames.join("") }), streamed()]);
  const directory = await mkdtemp(join(tmpdir(), "pool-load-"));
  try {
    const passed = await runLoadFromEnvironment(
      {
        ...deviceEnv,
        ...pool.witnessEnv,
        POOL_LOAD_GO: go,
        POOL_LOAD_OUTPUT_DIRECTORY: directory,
        POOL_LOAD_SHAPE: JSON.stringify({
          concurrency: 2,
          calls: 40,
          mix: [{ shape: "chat", weight: 1 }],
        }),
      },
      pool.client,
      () => {},
    );
    assert.equal(passed, false);
    const calls = (await readFile(join(directory, "calls.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(pool.seen.length < 40, "the failure stopped the run before its budget");
    assert.equal(calls.length, pool.seen.length, "every send that ended is recorded");
    const failed = calls.filter((call) => !call.pass);
    assert.equal(failed.length, 1);
    assert.deepEqual(failed[0].classes, ["failed"]);
    assert.equal(failed[0].attempts[0].verdict.reason, "error event");
    const run = JSON.parse(await readFile(join(directory, "run.json"), "utf8"));
    assert.equal(run.verdict.passed, false);
    assert.equal(run.verdict.firstFailure, failed[0].call);
    assert.match(
      await readFile(join(directory, "summary.txt"), "utf8"),
      /^load stopped_by call=\d+ kind=chat-short classes=failed attempts=1 status=200 end=complete reason=error_event$/mu,
    );
  } finally {
    pool.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a long armed run is judged without spreading its calls into one call's arguments", () => {
  const call: JudgedCall = {
    call: 1,
    worker: 0,
    kind: "chat-short",
    traceId: "0".repeat(32),
    startedAt: 1,
    endedAt: 2,
    attempts: [],
    classes: [],
    pass: true,
  };
  const verdict = verdictOf(
    Array.from({ length: 200_000 }, () => call),
    undefined,
    { armed: true, at: 1 },
  );
  assert.equal(verdict.calls, 200_000);
  assert.equal(verdict.restart?.kill, "seen");
});

test("a dispatch from a ref other than main goes red, and every other job runs only from main", () => {
  const workflow = parse(
    readFileSync(new URL("../../.github/workflows/pool-acceptance.yml", import.meta.url), "utf8"),
  ) as { jobs: Record<string, { if?: string; steps: { run?: string }[] }> };
  const { "refuse-other-refs": refuse, ...jobs } = workflow.jobs;
  assert.equal(refuse?.if, "github.ref != 'refs/heads/main'");
  assert.match(refuse!.steps.at(-1)!.run ?? "", /\bexit 1\b/u);
  assert.deepEqual(Object.keys(jobs).sort(), ["acceptance", "load"]);
  for (const job of Object.values(jobs))
    assert.match(job.if ?? "", /^github\.ref == 'refs\/heads\/main' && /u);
});

test("the load job reads only the test pool's device, in the emulated upstream's environment", () => {
  const workflow = parse(
    readFileSync(new URL("../../.github/workflows/pool-acceptance.yml", import.meta.url), "utf8"),
  ) as {
    jobs: Record<
      string,
      { environment?: { name: string }; steps: { env?: Record<string, string> }[] }
    >;
  };
  const load = workflow.jobs.load!;
  assert.equal(load.environment?.name, "emulated-upstream");
  const env = Object.assign({}, ...load.steps.map((step) => step.env ?? {}));
  assert.equal(env.POOL_ACCEPTANCE_TEST_DEVICE, "${{ secrets.POOL_ACCEPTANCE_TEST_DEVICE }}");
  assert.equal(env.POOL_ACCEPTANCE_DEVICE, undefined, "the release's device never reaches a load");
});

test("a run passes only with its own loop lag measured and under the limit, and prints it", () => {
  const call: JudgedCall = {
    call: 1,
    worker: 0,
    kind: "chat-short",
    traceId: "0".repeat(32),
    startedAt: 1,
    endedAt: 2,
    attempts: [],
    classes: [],
    pass: true,
  };
  const unarmed = { armed: false, at: undefined };
  const read = { read: true, sends: 1 };
  const shape = parseLoadShape(
    JSON.stringify({ concurrency: 1, durationMinutes: 1, mix: [{ shape: "chat", weight: 1 }] }),
  );
  const lines = (lag: number | undefined) =>
    summaryLines(
      {
        // The summary reads a passing call's sends; this one only carries the verdict's lag.
        calls: [],
        killAt: undefined,
        verdict: verdictOf([call], undefined, unarmed, undefined, lag, read),
      },
      shape,
    ).find((line) => line.startsWith("load io_lag"));
  assert.equal(verdictOf([call], undefined, unarmed, undefined, 12, read).passed, true);
  // Calls the mock's record was never read for are not in time, whatever their own classes say.
  assert.equal(verdictOf([call], undefined, unarmed, undefined, 12).passed, false);
  assert.equal(lines(12), `load io_lag_max_ms=12 limit_ms=${ioLagLimitMs}`);
  assert.equal(verdictOf([call], undefined, unarmed, undefined, ioLagLimitMs, read).passed, false);
  assert.equal(
    lines(ioLagLimitMs),
    `load io_lag_max_ms=${ioLagLimitMs} limit_ms=${ioLagLimitMs} timings_not_trusted`,
  );
  assert.equal(verdictOf([call], undefined, unarmed).passed, false);
  assert.match(lines(undefined)!, /io_lag_max_ms=unmeasured .* timings_not_trusted$/u);
});

test("each worker waits thinkSeconds after a call before its next, and the shape says so", async () => {
  const { run, lines } = await load(
    [streamed(), streamed(), streamed()],
    chatOnly(3, { thinkSeconds: 7 }),
  );
  assert.equal(run.calls.length, 3);
  for (const [previous, next] of run.calls.slice(0, -1).map((call, i) => [call, run.calls[i + 1]!]))
    assert.ok(
      next.startedAt - previous.endedAt >= 7_000,
      `${next.startedAt - previous.endedAt} ms`,
    );
  assert.ok(lines.some((line) => line.startsWith("load shape ") && line.includes(" think_s=7 ")));
  // Without it a worker sends back to back, as before.
  const back = await load([streamed(), streamed()], 2);
  assert.ok(back.run.calls[1]!.startedAt - back.run.calls[0]!.endedAt < 7_000);
});

test("thinkSeconds is a whole number of seconds from 0 to 600, and 0 by default", () => {
  assert.equal(chatOnly(1).thinkMs, 0);
  assert.equal(chatOnly(1, { thinkSeconds: 600 }).thinkMs, 600_000);
  for (const value of [-1, 601, 1.5, "5"])
    assert.throws(() => chatOnly(1, { thinkSeconds: value }), /POOL_LOAD_SHAPE thinkSeconds/u);
});
