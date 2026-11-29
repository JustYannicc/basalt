import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Effect } from "effect";
import { startJourneyEnvironment, unreferencedChunks } from "./journey-environment.mjs";

test("only chunks no main bundle reaches are stale, through other chunks too", () => {
  const bundles = mkdtempSync(join(tmpdir(), "journey-bundles-"));
  try {
    const file = (path, text = "") => {
      mkdirSync(join(bundles, path, ".."), { recursive: true });
      writeFileSync(join(bundles, path), text);
    };
    file("Api/api-main.js", 'import("./chunks/api-a-1.js"); export * from "./chunks/api-d-1.js";');
    file("Api/chunks/api-a-1.js", 'import { b } from "./api-b-1.js";');
    file("Api/chunks/api-b-1.js");
    file("Api/chunks/api-b-1.js.map");
    file("Api/chunks/api-d-1.js");
    // An earlier build's chunk and its map, which nothing reaches any more.
    file("Api/chunks/api-a-0.js");
    file("Api/chunks/api-a-0.js.map");
    // A worker without a main bundle keeps every chunk.
    file("Edge/chunks/edge-a-0.js");
    assert.deepEqual(unreferencedChunks(bundles).sort(), [
      join(bundles, "Api/chunks/api-a-0.js"),
      join(bundles, "Api/chunks/api-a-0.js.map"),
    ]);
  } finally {
    rmSync(bundles, { recursive: true, force: true });
  }
});

const twoHoursAgo = () => new Date(Date.now() - 2 * 60 * 60_000);

/**
 * One journey process in a throwaway checkout. Each scope runs against a stand-in environment that
 * makes a run folder and a fresh bucket, as the cloud stage does; an older run left an idle bucket
 * and a stale chunk. Then the process "exits" with `code`.
 */
async function journey({ scopes, code, linked = false, before = () => {}, ci = false }) {
  // The helper never sweeps on CI, and CI runs these tests: each case sets CI as it means to.
  const saved = process.env.CI;
  if (ci) process.env.CI = "true";
  else delete process.env.CI;
  const checkout = mkdtempSync(join(tmpdir(), "journey-checkout-"));
  const elsewhere = mkdtempSync(join(tmpdir(), "journey-elsewhere-"));
  const upstream = join(checkout, ".upstream");
  // A linked upstream is another tree's: the journey runs in it, but it isn't this checkout's.
  if (linked) symlinkSync(elsewhere, upstream);
  else mkdirSync(upstream);
  const r2 = join(upstream, "apps/hosted/cloud/.alchemy/local/r2");
  const chunks = join(upstream, "apps/hosted/cloud/.alchemy/bundles/Api/chunks");
  mkdirSync(join(r2, "dev_idle"), { recursive: true });
  writeFileSync(join(r2, "dev_idle", "blob"), "");
  utimesSync(join(r2, "dev_idle", "blob"), twoHoursAgo(), twoHoursAgo());
  utimesSync(join(r2, "dev_idle"), twoHoursAgo(), twoHoursAgo());
  mkdirSync(chunks, { recursive: true });
  writeFileSync(join(chunks, "api-old-0.js"), "");
  writeFileSync(join(chunks, "..", "api-main.js"), "");
  before(upstream);
  let exit;
  const directories = [];
  for (const [index, outcome] of scopes.entries()) {
    const directory = join(upstream, `.local/testing/run-${index}`);
    directories.push(directory);
    const start = () =>
      Effect.sync(() => {
        mkdirSync(directory, { recursive: true });
        mkdirSync(join(r2, `dev_run_${index}`));
        return { target: { directory } };
      });
    await Effect.runPromise(
      Effect.exit(
        startJourneyEnvironment(
          { target: "cloud" },
          start,
          upstream,
          (callback) => {
            exit = callback;
          },
          checkout,
        ).pipe(
          Effect.flatMap(() => (outcome === "green" ? Effect.void : Effect.fail(outcome))),
          Effect.scoped,
        ),
      ),
    );
  }
  exit?.(code);
  const state = {
    folders: directories.map((directory) => existsSync(directory)),
    freshBuckets: scopes.map((_, index) => existsSync(join(r2, `dev_run_${index}`))),
    idleBucket: existsSync(join(r2, "dev_idle")),
    staleChunk: existsSync(join(chunks, "api-old-0.js")),
  };
  rmSync(checkout, { recursive: true, force: true });
  rmSync(elsewhere, { recursive: true, force: true });
  if (saved === undefined) delete process.env.CI;
  else process.env.CI = saved;
  return state;
}

test("a journey that exits green removes its folders, idle buckets and stale chunks", async () => {
  // Its own fresh buckets stay: a bucket goes once nobody has written to it for an hour, so a live
  // stage that writes no marker keeps every bucket it uses.
  assert.deepEqual(await journey({ scopes: ["green", "green"], code: 0 }), {
    folders: [false, false],
    freshBuckets: [true, true],
    idleBucket: false,
    staleChunk: false,
  });
});

test("one red scope, or a red exit, keeps everything the journey made", async () => {
  const kept = {
    folders: [true, true],
    freshBuckets: [true, true],
    idleBucket: true,
    staleChunk: true,
  };
  // A green scope in a run that later turns red keeps its folder too: nothing goes until the end.
  assert.deepEqual(await journey({ scopes: ["green", "red"], code: 1 }), kept);
  assert.deepEqual(await journey({ scopes: ["green", "red"], code: 0 }), kept);
  assert.deepEqual(await journey({ scopes: ["green", "green"], code: 1 }), kept);
});

test("CI and a linked upstream keep everything", async () => {
  const kept = { folders: [true], freshBuckets: [true], idleBucket: true, staleChunk: true };
  assert.deepEqual(await journey({ scopes: ["green"], code: 0, ci: true }), kept);
  assert.deepEqual(await journey({ scopes: ["green"], code: 0, linked: true }), kept);
});

test("a live journey in the checkout stops the sweep; a dead one's marker does not", async () => {
  const marker = (pid) => (upstream) => {
    mkdirSync(join(upstream, ".local/journey-runs"), { recursive: true });
    writeFileSync(join(upstream, ".local/journey-runs", `${pid}-other`), "");
  };
  // The test runner's parent stands in for another live journey: only this run's folders go.
  assert.deepEqual(await journey({ scopes: ["green"], code: 0, before: marker(process.ppid) }), {
    folders: [false],
    freshBuckets: [true],
    idleBucket: true,
    staleChunk: true,
  });
  // A marker left by a killed process is cleared, so it never switches sweeping off.
  assert.deepEqual(await journey({ scopes: ["green"], code: 0, before: marker(2 ** 22 + 7) }), {
    folders: [false],
    freshBuckets: [true],
    idleBucket: false,
    staleChunk: false,
  });
});

test("a stage another process holds open keeps its buckets, and so does an unanswered check", async () => {
  const { stageInUse } = await import("./journey-environment.mjs");
  const stage = mkdtempSync(join(tmpdir(), "journey-stage-"));
  try {
    const exitWith =
      (status, stdout = "") =>
      () => {
        throw Object.assign(new Error("lsof"), { status, stdout });
      };
    assert.equal(
      stageInUse(stage, () => `${process.pid}\n`),
      false,
    );
    assert.equal(
      stageInUse(stage, () => `${process.pid}\n4242\n`),
      true,
    );
    // lsof exits 1 whenever some file in the tree has no holder, and still lists the holders it
    // found: on a real stage it always does.
    assert.equal(stageInUse(stage, exitWith(1)), false);
    assert.equal(stageInUse(stage, exitWith(1, `${process.pid}\n`)), false);
    assert.equal(stageInUse(stage, exitWith(1, `${process.pid}\n4242\n`)), true);
    // Any other failure, a timeout included, counts as in use.
    assert.equal(stageInUse(stage, exitWith(null)), true);
    assert.equal(stageInUse(stage, exitWith(2)), true);
    // A checkout with no stage has no buckets to keep, and lsof isn't asked.
    assert.equal(
      stageInUse(join(stage, "missing"), () => assert.fail("lsof must not run")),
      false,
    );
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
});
