import assert from "node:assert/strict";
import { test } from "node:test";
import { openDeploymentReadiness, bounded } from "./database-budget-readiness.ts";
import { handleDeploymentReadiness } from "../src/pool/deployment-readiness.ts";
const target = { candidate: "a".repeat(40), workerInput: "b".repeat(64), imageHash: "1234abcd" };
const key = "c".repeat(64);
// The upload the answering entrypoint runs; a ready controller runs the same one.
const upload = "11111111-1111-4111-8111-111111111111";

test("the release command uses only the signed private service and strips extra receipt fields", async () => {
  let disposals = 0,
    warms = 0;
  const connection = await openDeploymentReadiness({
    worker: "fixture-worker",
    accountId: "d".repeat(32),
    key,
    version: async () => upload,
    target,
    connect: async () => ({
      env: {
        POOL_OPERATIONS: {
          async fetch(request) {
            assert.equal(new URL(request.url).pathname, "/deployment-readiness");
            return handleDeploymentReadiness(
              request,
              target,
              key,
              async () => {
                warms++;
                return {
                  ...target,
                  desiredRevisionMatch: true,
                  instanceId: "e".repeat(64),
                  version: upload,
                  bootId: "fixture-boot",
                  readyAt: Date.now(),
                };
              },
              Date.now,
              upload,
            );
          },
        },
      },
      async dispose() {
        disposals++;
      },
    }),
  });
  try {
    const receipt = await connection.ready(new AbortController().signal);
    assert.equal(receipt.bootId, "fixture-boot");
    assert.equal(warms, 1);
    assert.doesNotMatch(JSON.stringify(receipt), /fixture-worker|http|secret/);
  } finally {
    await connection.close();
  }
  assert.equal(disposals, 1);
});
test("a bridge ignoring abort still cannot hold verification open", async () => {
  const abort = new AbortController();
  const work = bounded(new Promise<void>(() => {}), abort.signal);
  abort.abort();
  await assert.rejects(work, (error) => error instanceof Error && error.name === "AbortError");
});

for (const operation of ["ready", "adoption"] as const)
  test(`${operation} body parsing is bounded when response headers arrive but its body stalls`, async () => {
    const abort = new AbortController();
    let disposed = false,
      parsed = false;
    const connection = await openDeploymentReadiness({
      worker: "fixture-worker",
      accountId: "d".repeat(32),
      key,
      version: async () => upload,
      target,
      connect: async () => ({
        env: {
          POOL_OPERATIONS: {
            async fetch() {
              const response = new Response();
              Object.defineProperty(response, "json", {
                value: () => {
                  parsed = true;
                  abort.abort();
                  return new Promise(() => {});
                },
              });
              return response;
            },
          },
        },
        async dispose() {
          disposed = true;
        },
      }),
    });
    try {
      await assert.rejects(
        connection[operation](abort.signal),
        (error) => error instanceof Error && error.name === "AbortError",
      );
      assert.equal(parsed, true, "headers must complete before body parsing is aborted");
    } finally {
      await connection.close();
    }
    assert.equal(disposed, true);
  });

for (const status of [401, 409])
  test(`code adoption preserves the terminal HTTP ${status} refusal`, async () => {
    let requests = 0;
    const connection = await openDeploymentReadiness({
      worker: "fixture-worker",
      accountId: "d".repeat(32),
      key,
      version: async () => upload,
      target,
      connect: async () => ({
        env: {
          POOL_OPERATIONS: {
            async fetch() {
              requests++;
              return new Response(null, { status });
            },
          },
        },
        dispose: async () => {},
      }),
    });
    try {
      await assert.rejects(
        connection.adoption(new AbortController().signal),
        (error: unknown) => error instanceof Error && "status" in error && error.status === status,
      );
      assert.equal(requests, 1);
    } finally {
      await connection.close();
    }
  });

test("an already-aborted bound still handles a rejection from work that triggered abort", async () => {
  const abort = new AbortController();
  const work = (async () => {
    abort.abort();
    throw new Error("private rejected work");
  })();
  await assert.rejects(bounded(work, abort.signal), { name: "AbortError" });
});

test("a wait is said to be skipped only when the first read finds the controller on the entrypoint's upload", async () => {
  const { readyAfterAdoption, ReadinessResponseError } =
    await import("./database-budget-readiness.ts");
  const upload = "11111111-1111-4111-8111-111111111111";
  const ready = {
    ...target,
    instanceId: "d".repeat(64),
    desiredRevisionMatch: true as const,
    bootId: "boot",
    readyAt: 1,
  };
  const run = async (answers: unknown[]) => {
    const skipped: unknown[] = [];
    let call = 0;
    await readyAfterAdoption(
      {
        ready: async () => {
          const answer = answers[call++];
          if (answer instanceof Error) throw answer;
          return answer as typeof ready;
        },
      },
      target,
      {
        signal: new AbortController().signal,
        pause: async () => {},
        refused: () => {},
        skipped: (value) => skipped.push(value),
      },
    );
    return skipped;
  };
  const same = { ...ready, version: upload, entryVersion: upload };
  assert.deepEqual(await run([same]), [same]);
  // Ready only after a refusal: the wait ran, so nothing says it was skipped.
  assert.deepEqual(await run([new ReadinessResponseError(503), same]), []);
  // Another upload, or an unknown one on either side, is no skip either.
  for (const answer of [
    { ...ready, version: "22222222-2222-4222-8222-222222222222", entryVersion: upload },
    { ...ready, entryVersion: upload },
    { ...ready, version: upload },
    ready,
  ])
    assert.deepEqual(await run([answer]), []);
});

/**
 * A controller behind entrypoints of two uploads, as during a rollout: `entries` is the order
 * the versions answer in. Adoption reads that reach it are recorded with the entrypoint's version;
 * the first moves it to that version on its next read, as a handover's reset does.
 */
function rollout(entries: readonly string[], controller: { version: string }) {
  const offers: string[] = [];
  let answered = 0;
  let pending: string | undefined;
  const service = {
    async fetch(request: Request) {
      const entry = entries[Math.min(answered++, entries.length - 1)]!;
      if (pending) {
        controller.version = pending;
        pending = undefined;
      }
      return handleDeploymentReadiness(
        request,
        target,
        key,
        async (phase) => {
          if (phase === "adoption" && controller.version !== entry) {
            offers.push(entry);
            pending = entry;
          }
          return {
            ...target,
            instanceId: "e".repeat(64),
            version: controller.version,
            desiredRevisionMatch: true,
            bootId: "fixture-boot",
            readyAt: 1,
          };
        },
        Date.now,
        entry,
      );
    },
  };
  return { service, offers };
}

const wait = async (service: { fetch(request: Request): Promise<Response> }, version: string) => {
  const { readyAfterAdoption } = await import("./database-budget-readiness.ts");
  const connection = await openDeploymentReadiness({
    worker: "fixture-worker",
    accountId: "d".repeat(32),
    key,
    target,
    version: async () => version,
    connect: async () => ({ env: { POOL_OPERATIONS: service }, async dispose() {} }),
  });
  const skipped: unknown[] = [];
  let pauses = 0;
  try {
    const ready = await readyAfterAdoption(connection, target, {
      signal: new AbortController().signal,
      // A wait that never ends is a failure here, not a hang.
      pause: async () => {
        if (++pauses > 100) throw new Error("readiness never passed");
      },
      refused: () => {},
      skipped: (value) => skipped.push(value),
    });
    return { ready, skipped };
  } finally {
    await connection.close();
  }
};

test("case 1: old and new entrypoints interleaved: one handover, to the release's upload, never back", async () => {
  const previous = "00000000-0000-4000-8000-000000000000";
  const controller = { version: previous };
  // A minute of rollout, unevenly interleaved, so readiness and adoption reads each reach both the
  // previous upload's entrypoint and the release's.
  const order = [previous, previous, upload, previous, upload, upload, previous, upload, previous];
  const answers = Array.from({ length: 36 }, (_, index) => order[index % order.length]!);
  const { service, offers } = rollout(answers, controller);
  const { ready, skipped } = await wait(service, upload);
  assert.equal(ready.version, upload);
  assert.equal(controller.version, upload);
  // Only the release's own entrypoint started a handover, and only once.
  assert.deepEqual(offers, [upload]);
  assert.deepEqual(skipped, []);
});

test("case 2: a release that uploads nothing is ready at once on the unchanged upload, and says the wait was skipped", async () => {
  const controller = { version: upload };
  const { service, offers } = rollout([upload], controller);
  const { ready, skipped } = await wait(service, upload);
  assert.equal(ready.version, upload);
  assert.deepEqual(offers, []);
  assert.equal(skipped.length, 1);
});
