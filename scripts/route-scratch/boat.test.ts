import assert from "node:assert/strict";
import { test } from "node:test";
import {
  boatClient,
  BoatError,
  machineLabel,
  machineLabelValue,
  maxLifetimeSeconds,
} from "./boat.ts";

// A planted token and planted addresses: none of them may appear in any error or log line.
const token = "boat_PLANTED_TOKEN_route_scratch_0000";
const ipv4 = "198.51.100.77";
const ipv6 = "2001:db8::77";

interface FakeSandbox {
  id: string;
  name: string;
  labels: Record<string, string>;
  state: string;
  ip: string | null;
  body?: Record<string, unknown>;
}

/** Boat's API as its documentation describes it, held in memory. */
function fakeBoat(
  options: {
    ip?: string | null;
    readyAfter?: number;
    failCreateRead?: boolean;
    /** Boat answering a list without applying its label filter. */
    ignoreLabelFilter?: boolean;
  } = {},
) {
  const sandboxes = new Map<string, FakeSandbox>();
  const operations = new Map<string, { id: string; status: string; polls: number }>();
  const seen: { method: string; path: string; auth: string | null; headers: Headers }[] = [];
  let created = 0;
  let reads = 0;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    seen.push({
      method,
      path: url.pathname + url.search,
      auth: headers.get("Authorization"),
      headers,
    });
    if (headers.get("Authorization") !== `Bearer ${token}`)
      return json(401, { code: "unauthorized" });
    const path = url.pathname.replace(/^\/api\/v1/u, "");
    if (method === "POST" && path === "/sandboxes") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      created += 1;
      const id = `bx_${"abcdefgh".slice(0, 7)}${"23456789"[created % 8]}`;
      sandboxes.set(id, {
        id,
        name: String(body.name),
        labels: body.labels as Record<string, string>,
        state: "provisioning",
        ip: null,
        body,
      });
      return json(202, { ok: true, sandbox: { id, state: "provisioning" } });
    }
    const one = /^\/sandboxes\/(bx_[a-z0-9]{8})$/u.exec(path);
    if (one && method === "GET") {
      const sandbox = sandboxes.get(one[1]!);
      if (!sandbox) return json(404, { code: "not_found" });
      reads += 1;
      if (options.failCreateRead) return json(503, { code: "service_unavailable" });
      if (reads > (options.readyAfter ?? 1)) {
        sandbox.state = "ready";
        sandbox.ip = options.ip === undefined ? ipv4 : options.ip;
      }
      return json(200, { ok: true, sandbox });
    }
    if (one && method === "DELETE") {
      if (headers.get("X-Ascii-Confirm-Delete") !== one[1])
        return json(409, { code: "confirm_mismatch" });
      if (!sandboxes.has(one[1]!)) return json(404, { code: "not_found" });
      sandboxes.delete(one[1]!);
      const op = { id: `bdop_${one[1]}`, status: "pending", polls: 0 };
      operations.set(op.id, op);
      return json(202, { ok: true, operation: { id: op.id, status: op.status } });
    }
    const operation = /^\/deletion-operations\/([A-Za-z0-9_-]+)$/u.exec(path);
    if (operation && method === "GET") {
      const op = operations.get(operation[1]!);
      if (!op) return json(404, { code: "not_found" });
      op.polls += 1;
      if (op.polls > 1) op.status = "completed";
      return json(200, { ok: true, operation: { id: op.id, status: op.status } });
    }
    if (method === "GET" && path === "/sandboxes") {
      const [key, value] = (url.searchParams.get("label") ?? "").split("=");
      const items = [...sandboxes.values()].filter(
        (sandbox) => options.ignoreLabelFilter || sandbox.labels[key!] === value,
      );
      return json(200, {
        ok: true,
        sandboxes: items,
        pageInfo: { hasMore: false, nextCursor: null },
      });
    }
    return json(400, { code: "invalid_query" });
  }) as typeof globalThis.fetch;
  return { fetch, sandboxes, seen, created: () => created };
}

const client = (fake: ReturnType<typeof fakeBoat>) => {
  let now = 0;
  return boatClient({
    fetch: fake.fetch,
    token: () => token,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });
};

const setupScript = "#!/bin/sh\ntrue\n";
const forbidden = [token, ipv4, ipv6];
const assertClean = (text: string) => {
  for (const value of forbidden)
    assert.ok(!text.includes(value), `leaked ${value === token ? "the token" : "an address"}`);
};

test("one small machine is created with the hard lifetime and the test's label, and reads back as gone after delete", async () => {
  const fake = fakeBoat();
  const boat = client(fake);
  const machine = await boat.create({ name: "basalt-route-scratch-run1", setupScript });
  assert.equal(machine.address, ipv4);
  const body = fake.sandboxes.get(machine.sandboxId)!.body!;
  assert.equal(body.type, "small");
  assert.equal(body.ttlSeconds, maxLifetimeSeconds);
  assert.deepEqual(body.labels, { [machineLabel]: machineLabelValue });
  assert.equal(body.snapshots, false);
  assert.equal(fake.created(), 1);
  await boat.remove(machine.sandboxId);
  assert.equal(await boat.gone(machine.sandboxId), true);
  assert.equal(fake.sandboxes.size, 0);
});

test("a machine with no public IPv4 is deleted before the run fails, and the error names no address", async () => {
  const fake = fakeBoat({ ip: ipv6 });
  const boat = client(fake);
  const error = await boat
    .create({ name: "basalt-route-scratch-run2", setupScript })
    .catch((caught) => caught);
  assert.ok(error instanceof BoatError);
  assert.equal(error.code, "boat_machine_no_ipv4");
  assertClean(`${error.message} ${error.stack} ${JSON.stringify(error)}`);
  assert.equal(fake.sandboxes.size, 0, "the machine survived its failed create");
});

test("a machine that never becomes ready is deleted before the run fails", async () => {
  const fake = fakeBoat({ readyAfter: Number.POSITIVE_INFINITY });
  const error = await client(fake)
    .create({ name: "basalt-route-scratch-run3", setupScript })
    .catch((caught) => caught);
  assert.equal(error.code, "boat_machine_not_ready");
  assert.equal(fake.sandboxes.size, 0);
});

test("a read failure after Boat accepted the create still deletes the machine", async () => {
  const fake = fakeBoat({ failCreateRead: true });
  const error = await client(fake)
    .create({ name: "basalt-route-scratch-run4", setupScript })
    .catch((caught) => caught);
  assert.equal(error.code, "boat_request_failed");
  assert.equal(error.status, 503);
  assert.equal(fake.sandboxes.size, 0);
});

test("a lifetime above 90 minutes, a foreign name or an empty setup is refused before any request", async () => {
  const fake = fakeBoat();
  const boat = client(fake);
  for (const input of [
    { name: "basalt-route-scratch-run5", setupScript, ttlSeconds: maxLifetimeSeconds + 1 },
    { name: "basalt-route-scratch-run5", setupScript, ttlSeconds: 0 },
    { name: "production-exit", setupScript },
    { name: "basalt-route-scratch-run5", setupScript: "" },
  ]) {
    const error = await boat.create(input).catch((caught) => caught);
    assert.equal(error.code, "boat_props_refused");
  }
  assert.equal(fake.seen.length, 0);
});

test("a sweep deletes only this test's machines, and leaves everyone else's", async () => {
  const fake = fakeBoat();
  const boat = client(fake);
  const mine = await boat.create({ name: "basalt-route-scratch-old", setupScript });
  fake.sandboxes.set("bx_zzzzzzzz", {
    id: "bx_zzzzzzzz",
    name: "someone-elses-machine",
    labels: { owner: "someone" },
    state: "ready",
    ip: ipv4,
  });
  // Same label value, foreign name: a sweep refuses it as well.
  fake.sandboxes.set("bx_yyyyyyyy", {
    id: "bx_yyyyyyyy",
    name: "not-ours",
    labels: { [machineLabel]: machineLabelValue },
    state: "ready",
    ip: ipv4,
  });
  assert.equal(await boat.sweep(), 1);
  assert.equal(fake.sandboxes.has(mine.sandboxId), false);
  assert.equal(fake.sandboxes.has("bx_zzzzzzzz"), true);
  assert.equal(fake.sandboxes.has("bx_yyyyyyyy"), true);
});

test("a sweep refuses a machine with this test's name but not its label, even if Boat's filter lets it through", async () => {
  const fake = fakeBoat({ ignoreLabelFilter: true });
  const boat = client(fake);
  fake.sandboxes.set("bx_xxxxxxxx", {
    id: "bx_xxxxxxxx",
    name: "basalt-route-scratch-lookalike",
    labels: { [machineLabel]: "another-run" },
    state: "ready",
    ip: ipv4,
  });
  assert.equal(await boat.sweep(), 0);
  assert.equal(fake.sandboxes.has("bx_xxxxxxxx"), true);
});

test("deleting a machine that is already gone succeeds", async () => {
  const fake = fakeBoat();
  await client(fake).remove("bx_abcdefg2");
  assert.equal(fake.seen.at(-1)?.method, "GET");
});

test("the token travels only in the Authorization header, and no error text carries it or an address", async () => {
  const fake = fakeBoat({ ip: ipv6 });
  const boat = client(fake);
  const errors: unknown[] = [];
  const lines: string[] = [];
  const original = { log: console.log, error: console.error, warn: console.warn };
  for (const level of ["log", "error", "warn"] as const)
    console[level] = (...parts: unknown[]) => lines.push(parts.map(String).join(" "));
  try {
    errors.push(
      await boat
        .create({ name: "basalt-route-scratch-run6", setupScript })
        .catch((caught) => caught),
    );
    const unauthorised = boatClient({
      fetch: fake.fetch,
      token: () => `${token}_wrong`,
      now: () => 0,
      sleep: async () => {},
    });
    errors.push(await unauthorised.sweep().catch((caught) => caught));
  } finally {
    Object.assign(console, original);
  }
  for (const request of fake.seen) {
    assert.ok(!request.path.includes(token), "the token reached a URL");
    for (const [name, value] of request.headers)
      if (name.toLowerCase() !== "authorization")
        assert.ok(!value.includes(token), `the token reached ${name}`);
  }
  for (const error of errors) {
    assert.ok(error instanceof BoatError);
    assertClean(`${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error)}`);
  }
  assertClean(lines.join("\n"));
});
