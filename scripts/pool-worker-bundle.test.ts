import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { poolWorkerCompatibility } from "../src/pool/worker-compatibility.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const releaseCommit = /production-ops-release\.ts$/u;

interface WorkerBundler {
  build(options: {
    id: string;
    main: string;
    compatibility: { date: string; flags: string[] };
    entry: { kind: "external" };
    stack: { name: string; stage: string };
    extraOptions: { input: { plugins: { name: string; load(id: string): string | null }[] } };
  }): Effect.Effect<{ hash: string }, unknown>;
}

// Alchemy's own Worker bundler, as the release runs it: a plan uploads exactly when its hash moves.
const bundled = async (commit: string) => {
  const { WorkerBundle } = (await import(
    `${root}node_modules/alchemy/lib/Cloudflare/Workers/Sources/Rolldown.js`
  )) as { WorkerBundle: Effect.Effect<WorkerBundler> };
  return Effect.runPromise(
    Effect.gen(function* () {
      const bundler = yield* WorkerBundle;
      return yield* bundler.build({
        id: `PoolWorkerRelease${commit.slice(0, 1)}`,
        main: `${root}src/pool/worker.ts`,
        compatibility: {
          date: poolWorkerCompatibility.date,
          flags: [...poolWorkerCompatibility.flags],
        },
        entry: { kind: "external" },
        stack: { name: "basalt", stage: "test" },
        // The release commit each build would be prepared with, without writing the shared tree.
        extraOptions: {
          input: {
            plugins: [
              {
                name: "release-commit",
                load: (id) =>
                  releaseCommit.test(id)
                    ? `export const productionOpsRelease = "${commit}";\n`
                    : null,
              },
            ],
          },
        },
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
};

test("the pool Worker's bundle is byte-identical whatever release commit is prepared", async () => {
  const [first, second] = [await bundled("a".repeat(40)), await bundled("b".repeat(40))];
  assert.match(first.hash, /^[a-f0-9]{64}$/u);
  // Equal hashes: a release that changes nothing of the pool uploads nothing, so nothing drains.
  assert.equal(first.hash, second.hash);
});
