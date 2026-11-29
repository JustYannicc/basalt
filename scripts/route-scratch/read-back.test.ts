/**
 * A destroy's read-back reports the stage gone only when the registry shows it is, stops retrying
 * at its cap, and never starts a request that could end after its deadline.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readBackRetries, TeardownStopped } from "./cloudflare.ts";
import { indexDigest, lookalikeCloudflare, refusedAfterDelete } from "./test/fake-cloudflare.ts";
import { REQUEST_TIMEOUT_MS } from "./stage-api.mjs";

const chain = `sha256:${"c".repeat(64)}`;
/** A registry that accepts every delete of the stage's image and keeps the manifest listed. */
const keepsEverything = {
  refuse: { [indexDigest]: { stays: true } },
  refuseTag: { build1: { stays: true } },
};

test("chain artifacts the registry kept, refused on this run's own delete pass, settle the read-back", async () => {
  // Pinned against the stage caller: its delete pass must name each kept entry's digest.
  const fake = lookalikeCloudflare({
    artifacts: [
      {
        digest: chain,
        type: "application/vnd.cloudchamber.btrfs-chain.v1",
        refuse: { status: 409, code: "SINGLETON_ARTIFACT_EXISTS" },
      },
    ],
  });
  const { passed, record } = await fake.account().destroy();
  assert.equal(passed, true, JSON.stringify(record));
});

test("an image manifest the registry refuses never counts as kept", async () => {
  const fake = lookalikeCloudflare({
    artifacts: [
      {
        digest: chain,
        body: {
          schemaVersion: 2,
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          config: { mediaType: "application/vnd.oci.image.config.v1+json" },
        },
        refuse: { status: 409, code: "SINGLETON_ARTIFACT_EXISTS" },
      },
    ],
  });
  const { passed, record } = await fake.account().destroy();
  assert.equal(passed, false);
  assert.deepEqual(record.failedDeletes, ["image"]);
});

test("an accepted delete that leaves the manifest standing is never reported gone", async () => {
  const fake = lookalikeCloudflare(keepsEverything);
  const { passed, record } = await fake.account().destroy();
  assert.equal(passed, false, JSON.stringify(record));
  assert.equal((record.reads as unknown[]).length, 1 + readBackRetries);
  assert.deepEqual(record.failedDeletes, []);
});

test("a read-back that cannot read the manifests fails closed", async () => {
  const fake = lookalikeCloudflare(keepsEverything);
  const result = await fake
    .account({ fetcher: refusedAfterDelete(fake.fetcher, /\/manifests\//u, 503) })
    .destroy()
    .then(
      (value) => value,
      (error: unknown) => error,
    );
  if (result instanceof TeardownStopped) return;
  assert.equal((result as { passed: boolean }).passed, false, JSON.stringify(result));
});

test("no request starts once it could end past the deadline, and the read-back stops before it", async () => {
  for (const budget of [90_000, 8 * 60_000]) {
    let clock = 0;
    const starts: number[] = [];
    const fake = lookalikeCloudflare(keepsEverything);
    // Each request takes two seconds of the simulated clock, and each pause its full length.
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      starts.push(clock);
      clock += 2_000;
      return fake.fetcher(input, init);
    }) as typeof fetch;
    const result = await fake
      .account({
        fetcher,
        now: () => clock,
        deadline: budget,
        wait: async (ms) => {
          clock += ms;
        },
      })
      .destroy()
      .then(
        (value) => value,
        (error: unknown) => error,
      );
    for (const start of starts)
      assert.ok(start + REQUEST_TIMEOUT_MS <= budget, `request at ${start} past ${budget}`);
    assert.ok(clock <= budget, `ended at ${clock}`);
    assert.ok(!(result instanceof TeardownStopped), String(result));
    const { passed, record } = result as { passed: boolean; record: Record<string, unknown> };
    assert.equal(passed, false);
    if (budget === 90_000) assert.equal(record.readBackCut, true);
    else assert.equal((record.reads as unknown[]).length, 1 + readBackRetries);
  }
});
