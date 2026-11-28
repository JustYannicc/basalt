import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { stepTimings, type StepTiming } from "../../.upstream/e2e/support/step-timings.ts";

test("a setup's steps are written as they happen, so a cut-off step stays open", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "step-timings-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "setup-steps.json");
  const read = async () => JSON.parse(await readFile(file, "utf8")) as StepTiming[];
  await Effect.runPromise(
    Effect.gen(function* () {
      const timed = yield* stepTimings(file);
      assert.equal(yield* timed("first", Effect.sleep("30 millis").pipe(Effect.as(1))), 1);
      const failed = yield* Effect.exit(timed("second", Effect.fail("refused")));
      assert.ok(Exit.isFailure(failed));
      // A step still running when its hook deadline cuts the setup off. Its work starts only
      // after its opening write, so interrupting once it has started leaves that write whole.
      const started = yield* Deferred.make<void>();
      const hung = yield* Effect.forkChild(
        timed("third", Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))),
      );
      yield* Deferred.await(started);
      yield* Fiber.interrupt(hung);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
  const steps = await read();
  assert.deepEqual(
    steps.map(({ step, outcome }) => ({ step, outcome })),
    [
      { step: "first", outcome: "ok" },
      { step: "second", outcome: "failed" },
      // Interrupted before its end was written: open, with no duration.
      { step: "third", outcome: undefined },
    ],
  );
  assert.ok(steps[0]!.durationMs! >= 25, `first took ${steps[0]!.durationMs}`);
  assert.ok(steps[1]!.startedMs >= steps[0]!.startedMs + steps[0]!.durationMs!);
  assert.equal(steps[2]!.durationMs, undefined);
});
