/**
 * A registry credential lasts 15 minutes and a stage run can last longer: a deploy that builds an
 * image takes up to half an hour. Every list and delete must still authenticate, and a manifest
 * read must go to the credential its tag list was answered to, whatever was minted since.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { stageCloudflare } from "./api.mjs";
import { fakeAccount } from "./test/fake-account.mjs";

const lifetime = 15 * 60_000;
const image = "acct/basalt-route-scratch-2-pool";

/** A stage over a registry whose credentials expire; `after` sees each request once answered. */
function stage(after = () => {}) {
  let clock = Date.parse("2026-11-29T09:00:00Z");
  const now = () => clock;
  const advance = (ms) => (clock += ms);
  const fake = fakeAccount({
    accountId: "acct",
    tags: { [image]: ["latest"] },
    credentialLifetimeMs: lifetime,
    now,
  });
  const fetcher = async (url, init) => {
    const answer = await fake.fetcher(url, init);
    after(new URL(url), init, advance);
    return answer;
  };
  const api = stageCloudflare({
    accountId: "acct",
    token: "t",
    prefix: "basalt-route-scratch-2",
    fetcher,
    now,
  });
  return { fake, api, advance };
}
const mints = (fake, access) =>
  fake.calls.filter(
    (call) =>
      call.path.endsWith("/credentials") && JSON.parse(call.body).permissions.includes(access),
  ).length;
const registryCalls = (fake) =>
  fake.calls.filter((call) => call.host === "registry.cloudflare.com");

test("an inventory after a deploy longer than the credential's lifetime still authenticates", async () => {
  const { fake, api, advance } = stage();
  assert.deepEqual(
    (await api.images()).map((row) => row.tags),
    [["latest"]],
  );
  // The deploy that builds the pool image.
  advance(30 * 60_000);
  assert.deepEqual(
    (await api.images()).map((row) => row.tags),
    [["latest"]],
  );
  assert.equal(mints(fake, "pull"), 2);
});

test("a manifest read goes to its tag list's credential even after a new one could be minted", async () => {
  let lists = 0;
  const { fake, api } = stage((url, _init, advance) => {
    // Between the second tag list's answer and its reads: past the renewal point, inside the life.
    if (url.pathname.endsWith("/tags/list") && ++lists === 2) advance(lifetime - 60_000);
  });
  const [row] = await api.images();
  const standing = await api.standing(row);
  assert.equal(lists, 2);
  assert.equal(standing.facts.read.ok, 1);
  const calls = registryCalls(fake);
  const list = calls.findLast((call) => call.path.endsWith("/tags/list"));
  const reads = calls.filter((call) => call.path.includes("/manifests/"));
  assert.ok(reads.length > 0);
  for (const read of reads) assert.equal(read.authorization, list.authorization);
  assert.equal(mints(fake, "pull"), 1, "a read never mints");
});

test("a delete after the push credential's lifetime still authenticates", async () => {
  let jumped = false;
  const { fake, api } = stage((_url, init, advance) => {
    if (!jumped && init?.method === "DELETE") {
      jumped = true;
      advance(lifetime + 60_000);
    }
  });
  const [row] = await api.images();
  const removed = await api.removeImage(row);
  assert.ok(jumped);
  assert.equal(removed.deletes.delete.refused, 0, JSON.stringify(removed.deletes));
  const deletes = registryCalls(fake).filter((call) => call.method === "DELETE");
  assert.ok(deletes.length > 1);
  assert.notEqual(deletes.at(-1).authorization, deletes[0].authorization);
  assert.equal(mints(fake, "push"), 2);
});

test("a credential outside its reserve is reused, one inside it is not, and nothing returned carries one", async () => {
  const { fake, api, advance } = stage();
  const first = await api.images();
  advance(lifetime - 3 * 60_000);
  const second = await api.images();
  const standing = await api.standing(second[0]);
  assert.equal(mints(fake, "pull"), 1);
  // Still valid, but too close to its end for a list's reads to follow it safely.
  advance(2 * 60_000);
  const third = await api.images();
  assert.equal(mints(fake, "pull"), 2);
  const returned = JSON.stringify([first, second, standing, third]);
  for (const call of registryCalls(fake)) {
    assert.ok(call.authorization, call.path);
    assert.ok(!returned.includes(call.authorization));
    assert.ok(!returned.includes(call.authorization.slice("Basic ".length)));
  }
});
