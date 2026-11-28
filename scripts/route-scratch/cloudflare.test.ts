import assert from "node:assert/strict";
import { test } from "node:test";
import { counts, deployed, empty, inert, TeardownStopped } from "./cloudflare.ts";
import { fakeCloudflare, gatewayImage } from "./test/fake-cloudflare.ts";

const stage = "test-route-scratch-1" as const;

test("the inventory holds the stage's own resources by its prefix, and nothing else", async () => {
  const fake = fakeCloudflare();
  const found = await fake.account().inventory();
  assert.deepEqual(
    found.applications.map((row) => row.name),
    [gatewayImage],
  );
  assert.deepEqual(
    found.scripts.map((row) => row.id),
    ["basalt-route-scratch-1-pool"],
  );
  assert.deepEqual(
    found.namespaces.map((row) => row.id),
    ["ns-1"],
  );
  assert.deepEqual(
    found.images.map((image) => image.name),
    [gatewayImage],
  );
  assert.equal(deployed(found, stage), true);
  assert.equal(empty(found), false);
  assert.equal(inert(found), false);
});

test("a destroy deletes everything the stage owns, its gateway image included, and nothing else", async () => {
  const fake = fakeCloudflare();
  const { passed, record } = await fake.account().destroy();
  assert.equal(passed, true);
  assert.deepEqual(record.found, { applications: 1, namespaces: 1, scripts: 1, images: 1 });
  assert.deepEqual(record.failedDeletes, []);
  assert.deepEqual(
    fake.live.applications.map((row) => (row as { name: string }).name),
    ["basalt-route-scratch-2-route-gateway", "basalt-production-poolcontainer"],
  );
  assert.deepEqual(
    fake.live.scripts.map((row) => (row as { id: string }).id),
    ["basalt-production-poolworker"],
  );
  assert.deepEqual(fake.live.tags[`acct/${gatewayImage}`], []);
  assert.deepEqual(fake.live.tags["acct/basalt-route-scratch-2-route-gateway"], ["v1"]);
  assert.deepEqual(fake.live.tags["acct/basalt-poolcontainer-production"], ["v1"]);
  const deletes = fake.calls.filter((call) => call.method === "DELETE");
  assert.ok(deletes.length > 0);
  assert.ok(
    deletes.every(
      (call) => call.path.includes("basalt-route-scratch-1-") || call.path.endsWith("/app-1"),
    ),
    JSON.stringify(deletes.map((call) => call.path)),
  );
  // The image goes by its tag first, as the platform's own tool deletes one.
  assert.ok(deletes.some((call) => call.path.endsWith("/manifests/build1")));
  assert.equal(empty(await fake.account().inventory()), true);
});

test("reads ask only to pull; only a delete asks for push, and every grant lasts 15 minutes", async () => {
  const fake = fakeCloudflare();
  await fake.account().inventory();
  await fake.account().destroy();
  const grants = fake.calls
    .filter((call) => call.path.endsWith("/credentials"))
    .map(
      (call) =>
        JSON.parse(call.body ?? "{}") as { permissions: string[]; expiration_minutes: number },
    );
  assert.deepEqual(
    grants.map((grant) => grant.permissions.join("+")),
    ["pull", "pull", "pull+push"],
  );
  assert.ok(grants.every((grant) => grant.expiration_minutes === 15));
});

test("the read-back fails while an image remains, and the record says what each delete answered", async () => {
  const fake = fakeCloudflare({ refuseImageDelete: true });
  const { passed, record } = await fake.account().destroy();
  assert.equal(passed, false);
  assert.deepEqual(record.failedDeletes, ["image"]);
  assert.equal((record.stops as unknown[]).length, 1);
  assert.deepEqual(record.reads, [{ applications: 0, namespaces: 0, scripts: 0, images: 1 }]);
  const after = await fake.account().inventory();
  assert.equal(inert(after), true);
  assert.equal(after.images.length, 1);
  assert.equal(empty(after), false);
});

test("only what runs makes the stage exist: its image repository alone is inert", async () => {
  const fake = fakeCloudflare();
  fake.live.applications.splice(0, 1);
  fake.live.scripts.splice(0, 1);
  fake.live.namespaces.splice(0, 1);
  const found = await fake.account().inventory();
  assert.equal(inert(found), true);
  assert.deepEqual(counts(found), { applications: 0, namespaces: 0, scripts: 0, images: 1 });
});

test("a destroy out of time stops with the record it gathered, and sends nothing after", async () => {
  const fake = fakeCloudflare();
  // Less than one request's timeout is left before the deadline.
  const account = fake.account({ now: () => 59_000, deadline: 60_000 });
  const stopped = await account.destroy().then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(stopped instanceof TeardownStopped);
  assert.equal(stopped.record.readBack, "not-completed");
  assert.equal(fake.calls.length, 0, "no request starts once a full one no longer fits");
});
