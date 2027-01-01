import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { providerBoat } from "./boat-machine.ts";
import { exitStage } from "./exit-run.ts";
import { recordedMachines, recordMachine } from "./machine-ids.ts";
import { probeBoat } from "./probe.ts";
import { sweepBoat, sweepStep } from "./sweep.ts";
import {
  boatClient,
  BoatError,
  isPublicIPv4,
  machineLabel,
  machineLabelValue,
  maxLifetimeSeconds,
} from "./boat.ts";

// A planted token and planted addresses: none of them may appear in any error or log line.
const token = "boat_PLANTED_TOKEN_route_scratch_0000";
const ipv4 = "198.51.100.77";
const ipv6 = "2001:db8::77";
const label = { [machineLabel]: machineLabelValue };

interface FakeSandbox {
  id: string;
  name: string;
  labels?: Record<string, string>;
  state: string;
  ip: string | null;
  body?: Record<string, unknown>;
}

interface FakeOptions {
  /** Each read of a provisioning machine advances along this list; the last value then stays. */
  ips?: (string | null)[];
  readyAfter?: number;
  failCreateRead?: boolean;
  /** How many POSTs Boat accepts but answers with this failure instead of the id. */
  postAcceptedThen?: { times: number; failure: "throw" | 503 | "no-id" };
  ignoreLabelFilter?: boolean;
  listWithoutKey?: boolean;
  pageSize?: number;
  dropCursor?: boolean;
  deleteConflict?: (id: string) => boolean;
  operationStuck?: boolean;
  /** The label list leaves out stopped (`archived`) machines, the case Boat's docs leave open. */
  listHidesStopped?: boolean;
  /** Boat's answer to a command; the request it received is in `commandsSent`. */
  exec?: () => { status: number; body: Record<string, unknown> };
}

/** Boat's API as its documentation describes it, held in memory. */
function fakeBoat(options: FakeOptions = {}) {
  const sandboxes = new Map<string, FakeSandbox>();
  const byKey = new Map<string, string>();
  const operations = new Map<string, { id: string; status: string; polls: number }>();
  const seen: { method: string; path: string; headers: Headers }[] = [];
  const commandsSent: Record<string, unknown>[] = [];
  let created = 0;
  let reads = 0;
  let posts = 0;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    // As real fetch does, building the headers throws on a value no header may carry.
    const headers = new Headers(init?.headers);
    seen.push({ method, path: url.pathname + url.search, headers });
    if (headers.get("Authorization") !== `Bearer ${token}`)
      return json(401, { code: "unauthorized" });
    const path = url.pathname.replace(/^\/api\/v1/u, "");
    if (method === "POST" && path === "/sandboxes") {
      posts += 1;
      const key = headers.get("Idempotency-Key") ?? "";
      let id = byKey.get(key);
      if (id === undefined) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        created += 1;
        id = `bx_0OIl${String(created).padStart(4, "0")}`;
        byKey.set(key, id);
        sandboxes.set(id, {
          id,
          name: String(body.name),
          labels: body.labels as Record<string, string>,
          state: "provisioning",
          ip: null,
          body,
        });
      }
      const failing = options.postAcceptedThen;
      if (failing && posts <= failing.times) {
        if (failing.failure === "throw") throw new TypeError("fetch failed");
        if (failing.failure === 503) return json(503, { code: "service_unavailable" });
        return json(202, { ok: true, sandbox: { state: "provisioning" } });
      }
      return json(202, { ok: true, sandbox: { id, state: "provisioning" } });
    }
    const command = /^\/sandboxes\/(bx_[A-Za-z0-9]+)\/commands$/u.exec(path);
    if (command && method === "POST") {
      if (!sandboxes.has(command[1]!)) return json(404, { code: "not_found" });
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      commandsSent.push(body);
      const answer = options.exec?.() ?? {
        status: 200,
        body: { ok: true, type: "command.finished", exitCode: 0, stdout: "", stderr: "" },
      };
      return json(answer.status, answer.body);
    }
    const one = /^\/sandboxes\/(bx_[A-Za-z0-9]+)$/u.exec(path);
    if (one && method === "GET") {
      const sandbox = sandboxes.get(one[1]!);
      if (!sandbox) return json(404, { code: "not_found" });
      if (options.failCreateRead) return json(503, { code: "service_unavailable" });
      if (sandbox.body !== undefined) {
        // A machine this fake created: ready after `readyAfter` reads, then its address follows `ips`.
        reads += 1;
        const after = reads - (options.readyAfter ?? 1);
        if (after > 0) {
          const ips = options.ips ?? [ipv4];
          sandbox.state = "ready";
          sandbox.ip = ips[Math.min(after - 1, ips.length - 1)] ?? null;
        }
      }
      return json(200, { ok: true, sandbox });
    }
    if (one && method === "DELETE") {
      if (headers.get("X-Ascii-Confirm-Delete") !== one[1])
        return json(409, { code: "confirm_mismatch" });
      if (options.deleteConflict?.(one[1]!)) return json(409, { code: "sandbox_busy" });
      if (!sandboxes.has(one[1]!)) return json(404, { code: "not_found" });
      if (!options.operationStuck) sandboxes.delete(one[1]!);
      const op = { id: `bdop_${one[1]}`, status: "pending", polls: 0 };
      operations.set(op.id, op);
      return json(202, { ok: true, operation: { id: op.id, status: op.status } });
    }
    const operation = /^\/deletion-operations\/([A-Za-z0-9_-]+)$/u.exec(path);
    if (operation && method === "GET") {
      const op = operations.get(operation[1]!);
      if (!op) return json(404, { code: "not_found" });
      op.polls += 1;
      if (op.polls > 1) op.status = options.operationStuck ? "blocked" : "completed";
      return json(200, { ok: true, operation: { id: op.id, status: op.status } });
    }
    if (method === "GET" && path === "/sandboxes") {
      const [key, value] = (url.searchParams.get("label") ?? "").split("=");
      const all = [...sandboxes.values()].filter(
        (sandbox) =>
          (options.ignoreLabelFilter || sandbox.labels?.[key!] === value) &&
          !(options.listHidesStopped && sandbox.state === "archived"),
      );
      if (options.listWithoutKey) return json(200, { ok: true, items: all });
      const size = options.pageSize ?? 200;
      const start = Number(url.searchParams.get("cursor") ?? 0);
      const page = all.slice(start, start + size);
      const hasMore = start + size < all.length;
      return json(200, {
        ok: true,
        sandboxes: page,
        pageInfo: {
          hasMore,
          nextCursor: hasMore && !options.dropCursor ? String(start + size) : null,
        },
      });
    }
    return json(400, { code: "invalid_query" });
  }) as typeof globalThis.fetch;
  return { fetch, sandboxes, seen, commandsSent, created: () => created, posts: () => posts };
}

const client = (fake: ReturnType<typeof fakeBoat>, secret = token) => {
  let now = 0;
  return boatClient({
    fetch: fake.fetch,
    token: () => secret,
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
const failure = (work: Promise<unknown>) =>
  work.then(
    () => assert.fail("expected a failure"),
    (error: unknown) => {
      assert.ok(error instanceof BoatError, "every failure is a BoatError");
      assertClean(`${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error)}`);
      return error;
    },
  );
const ours = (name: string, id: string, extra: Partial<FakeSandbox> = {}): FakeSandbox => ({
  id,
  name,
  labels: label,
  state: "ready",
  ip: ipv4,
  ...extra,
});

test("one small machine is created with the hard lifetime and the test's label, and reads back as gone after delete", async () => {
  const fake = fakeBoat();
  const boat = client(fake);
  const machine = await boat.create({ name: "basalt-route-scratch-run1", setupScript });
  assert.equal(machine.address, ipv4);
  const body = fake.sandboxes.get(machine.sandboxId)!.body!;
  assert.equal(body.type, "small");
  assert.equal(body.ttlSeconds, maxLifetimeSeconds);
  assert.deepEqual(body.labels, label);
  assert.equal(body.snapshots, false);
  assert.equal(body.noEnv, true, "the account's secrets attach to the machine");
  assert.equal(body.monitoring, false, "Boat keeps the command history");
  // The run's own policy, on its own machine only: open both ways, as the gateway needs.
  assert.deepEqual(body.network, { mode: "open", inbound: "open" });
  assert.deepEqual(Object.keys(body).sort(), [
    "labels",
    "monitoring",
    "name",
    "network",
    "noEnv",
    "setupScript",
    "snapshots",
    "ttlSeconds",
    "type",
  ]);
  assert.equal(fake.created(), 1);
  await boat.remove(machine.sandboxId);
  assert.equal(await boat.read(machine.sandboxId), undefined);
  assert.equal(fake.sandboxes.size, 0);
});

test("a lost answer to an accepted create is replayed with the same key: still one machine", async () => {
  const fake = fakeBoat({ postAcceptedThen: { times: 1, failure: "throw" } });
  const machine = await client(fake).create({ name: "basalt-route-scratch-replay", setupScript });
  assert.equal(fake.posts(), 2);
  assert.equal(fake.created(), 1);
  assert.equal(fake.sandboxes.has(machine.sandboxId), true);
});

test("an accepted create whose id never arrives is found by its name and deleted before the run fails", async () => {
  for (const kind of ["throw", 503, "no-id"] as const) {
    const fake = fakeBoat({ postAcceptedThen: { times: 2, failure: kind } });
    await failure(client(fake).create({ name: `basalt-route-scratch-lost-${kind}`, setupScript }));
    assert.equal(fake.created(), 1, `${kind}: more than one machine`);
    assert.equal(fake.sandboxes.size, 0, `${kind}: the machine survived its failed create`);
  }
});

test("a machine with no public IPv4 is deleted before the run fails", async () => {
  for (const ip of [ipv6, "10.0.0.7", "100.64.0.9", "192.168.1.2", "127.0.0.1"]) {
    const fake = fakeBoat({ ips: [ip] });
    const error = await failure(
      client(fake).create({ name: "basalt-route-scratch-v6", setupScript }),
    );
    assert.equal(error.code, "boat_machine_no_ipv4", ip);
    assert.equal(fake.sandboxes.size, 0, `${ip}: the machine survived`);
  }
});

test("a machine that is ready before its address is assigned is waited for, not failed", async () => {
  const fake = fakeBoat({ ips: [null, null, ipv4] });
  const machine = await client(fake).create({ name: "basalt-route-scratch-late", setupScript });
  assert.equal(machine.address, ipv4);
});

test("a machine that never becomes ready, or whose reads fail, is deleted before the run fails", async () => {
  for (const options of [{ readyAfter: Number.POSITIVE_INFINITY }, { failCreateRead: true }]) {
    const fake = fakeBoat(options);
    await failure(client(fake).create({ name: "basalt-route-scratch-slow", setupScript }));
    assert.equal(fake.sandboxes.size, 0);
  }
});

test("a cleanup that fails is reported as such, never swallowed", async () => {
  const fake = fakeBoat({ ips: [ipv6], deleteConflict: () => true });
  const error = await failure(
    client(fake).create({ name: "basalt-route-scratch-stuck", setupScript }),
  );
  assert.equal(error.code, "boat_cleanup_failed");
});

test("a deletion that stays blocked fails rather than reporting the machine gone", async () => {
  const fake = fakeBoat({ operationStuck: true });
  fake.sandboxes.set("bx_stuck001", ours("basalt-route-scratch-x", "bx_stuck001"));
  const error = await failure(client(fake).remove("bx_stuck001"));
  assert.equal(error.code, "boat_delete_incomplete");
});

test("a lifetime above the run's cap, a foreign name or an empty setup is refused before any request", async () => {
  const fake = fakeBoat();
  const boat = client(fake);
  for (const input of [
    { name: "basalt-route-scratch-run5", setupScript, ttlSeconds: maxLifetimeSeconds + 1 },
    { name: "basalt-route-scratch-run5", setupScript, ttlSeconds: 0 },
    { name: "production-exit", setupScript },
    { name: "basalt-route-scratch-run5", setupScript: "" },
  ]) {
    const error = await failure(boat.create(input));
    assert.equal(error.code, "boat_props_refused");
  }
  assert.equal(fake.seen.length, 0);
});

test("a sweep deletes every machine of this test its one page lists, whatever its id looks like", async () => {
  const fake = fakeBoat();
  for (let n = 0; n < 5; n += 1)
    fake.sandboxes.set(`bx_0OIl000${n}`, ours(`basalt-route-scratch-old${n}`, `bx_0OIl000${n}`));
  fake.sandboxes.set("bx_other001", {
    ...ours("someone-elses", "bx_other001"),
    labels: { owner: "x" },
  });
  const boat = client(fake);
  assert.equal(await boat.sweep(), 5);
  assert.equal(await boat.remaining(), 0);
  assert.deepEqual([...fake.sandboxes.keys()], ["bx_other001"]);
});

test("a sweep that can't read Boat's answer fails; it never reports nothing left", async () => {
  const fake = fakeBoat({ listWithoutKey: true });
  fake.sandboxes.set("bx_a0000001", ours("basalt-route-scratch-a", "bx_a0000001"));
  const error = await failure(client(fake).sweep());
  assert.equal(error.code, "boat_response_invalid");
});

test("a label list that runs past one page fails loudly: there are machines nobody removed", async () => {
  // A job makes two machines; a longer list means leftovers, each billed until its lifetime cap
  // stops it. The sweep reads red, and the daily sweep and then a person look at it.
  const fake = fakeBoat({ pageSize: 1 });
  fake.sandboxes.set("bx_a0000001", ours("basalt-route-scratch-a", "bx_a0000001"));
  fake.sandboxes.set("bx_b0000002", ours("basalt-route-scratch-b", "bx_b0000002"));
  for (const read of [() => client(fake).sweep(), () => client(fake).remaining()])
    assert.equal((await failure(read())).code, "boat_list_too_long");
});

test("a sweep leaves a labelled machine it can't recognise alone, and fails", async () => {
  for (const stranger of [
    { name: "not-ours" },
    { name: "basalt-route-scratch-nolabels", labels: undefined },
    { name: "basalt-route-scratch-lookalike", labels: { [machineLabel]: "another-run" } },
  ]) {
    const fake = fakeBoat({ ignoreLabelFilter: true });
    fake.sandboxes.set("bx_mine0001", ours("basalt-route-scratch-mine", "bx_mine0001"));
    fake.sandboxes.set("bx_strange1", { ...ours("x", "bx_strange1"), ...stranger });
    const error = await failure(client(fake).sweep());
    assert.equal(error.code, "boat_sweep_incomplete");
    assert.equal(fake.sandboxes.has("bx_mine0001"), false, "its own machine was not deleted");
    assert.equal(
      fake.sandboxes.has("bx_strange1"),
      true,
      "a machine it can't recognise was deleted",
    );
  }
});

test("a sweep tries every machine even after one deletion fails, then fails", async () => {
  const fake = fakeBoat({ deleteConflict: (id) => id === "bx_first001" });
  fake.sandboxes.set("bx_first001", ours("basalt-route-scratch-1", "bx_first001"));
  fake.sandboxes.set("bx_second02", ours("basalt-route-scratch-2", "bx_second02"));
  const error = await failure(client(fake).sweep());
  assert.equal(error.code, "boat_sweep_incomplete");
  assert.equal(fake.sandboxes.has("bx_second02"), false);
});

test("a machine whose create never recorded an id is found by its exact name for the destroy", async () => {
  const fake = fakeBoat();
  fake.sandboxes.set("bx_found001", ours("basalt-route-scratch-crashed", "bx_found001"));
  fake.sandboxes.set("bx_other002", ours("basalt-route-scratch-crashed-2", "bx_other002"));
  const boat = client(fake);
  const found = await boat.findByName("basalt-route-scratch-crashed");
  assert.deepEqual(found, { sandboxId: "bx_found001", address: ipv4 });
  assert.equal(await boat.findByName("basalt-route-scratch-absent"), undefined);
});

test("deleting a machine that is already gone succeeds", async () => {
  const fake = fakeBoat();
  await client(fake).remove("bx_abcdefg2");
  assert.equal(fake.seen.at(-1)?.method, "GET");
});

test("the token travels only in the Authorization header, and no error carries it or an address", async () => {
  const fake = fakeBoat({ ips: [ipv6] });
  await failure(client(fake).create({ name: "basalt-route-scratch-run6", setupScript }));
  await failure(client(fake, `${token}_wrong`).sweep());
  // A token fetch can't put in a header throws inside fetch; the error must not quote it.
  await failure(client(fake, `${token}\nX-Injected: 1`).sweep());
  for (const request of fake.seen) {
    assert.ok(!request.path.includes(token), "the token reached a URL");
    for (const [name, value] of request.headers)
      if (name.toLowerCase() !== "authorization")
        assert.ok(!value.includes(token), `the token reached ${name}`);
  }
});

// A command may carry a certificate and its output a pre-auth key; neither may reach an error.
const plantedCommand = "printf '%s' 'hskey-auth-PLANTEDcmd00-secret' | true";
const plantedOutput = "PLANTED_STDOUT hskey-auth-PLANTEDout00";
const plantedError = "PLANTED_STDERR 100.64.0.9";
const execFailure = (work: Promise<unknown>) =>
  failure(work).then((error) => {
    const text = `${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error)}`;
    for (const value of [plantedCommand, "PLANTEDcmd00", plantedOutput, plantedError])
      assert.ok(!text.includes(value), `an exec error carried ${value}`);
    return error;
  });

test("a command runs on the machine over Boat's command API and returns its exit code and output", async () => {
  const fake = fakeBoat({
    exec: () => ({
      status: 200,
      body: {
        ok: true,
        type: "command.finished",
        success: false,
        exitCode: 3,
        stdout: "ran\n",
        stderr: "warned",
        timedOut: false,
      },
    }),
  });
  fake.sandboxes.set("bx_exec0001", ours("basalt-route-scratch-e", "bx_exec0001"));
  const result = await client(fake).exec("bx_exec0001", "echo hi", { timeoutSeconds: 90 });
  assert.deepEqual(result, { exitCode: 3, stdout: "ran\n", stderr: "warned" });
  assert.deepEqual(fake.commandsSent, [{ command: "echo hi", timeoutSeconds: 90 }]);
  const sent = fake.seen.at(-1)!;
  assert.equal(sent.method, "POST");
  assert.equal(sent.path, "/api/v1/sandboxes/bx_exec0001/commands");
});

test("a command Boat refuses is boat_exec_failed with its status and code, and carries no command or output", async () => {
  const fake = fakeBoat({
    exec: () => ({
      status: 502,
      body: {
        ok: false,
        code: "boat_direct_failed",
        message: plantedOutput,
        stdout: plantedOutput,
      },
    }),
  });
  fake.sandboxes.set("bx_exec0002", ours("basalt-route-scratch-e", "bx_exec0002"));
  const error = await execFailure(
    client(fake).exec("bx_exec0002", plantedCommand, { timeoutSeconds: 30 }),
  );
  assert.equal(error.code, "boat_exec_failed");
  assert.equal(error.status, 502);
  // Boat's own code is dropped when it could be confused with ours.
  assert.equal(error.boatCode, undefined);
  const missing = await execFailure(
    client(fake).exec("bx_absent01", plantedCommand, { timeoutSeconds: 30 }),
  );
  assert.equal(missing.code, "boat_exec_failed");
  assert.equal(missing.status, 404);
  assert.equal(missing.boatCode, "not_found");
});

test("truncated output fails rather than being parsed as whole", async () => {
  const fake = fakeBoat({
    exec: () => ({
      status: 200,
      body: { ok: true, exitCode: 0, stdout: plantedOutput, stderr: "", stdoutTruncated: true },
    }),
  });
  fake.sandboxes.set("bx_exec0003", ours("basalt-route-scratch-e", "bx_exec0003"));
  const error = await execFailure(
    client(fake).exec("bx_exec0003", plantedCommand, { timeoutSeconds: 30 }),
  );
  assert.equal(error.code, "boat_exec_truncated");
});

test("an answer without an exit code and both outputs is refused", async () => {
  for (const body of [
    { ok: true, exitCode: "0", stdout: "", stderr: "" },
    { ok: true, exitCode: 0, stdout: plantedOutput },
    { ok: true, exitCode: 1.5, stdout: "", stderr: plantedError },
  ]) {
    const fake = fakeBoat({ exec: () => ({ status: 200, body }) });
    fake.sandboxes.set("bx_exec0004", ours("basalt-route-scratch-e", "bx_exec0004"));
    const error = await execFailure(
      client(fake).exec("bx_exec0004", plantedCommand, { timeoutSeconds: 30 }),
    );
    assert.equal(error.code, "boat_response_invalid");
  }
});

test("a command that timed out on the machine returns a null exit code", async () => {
  const fake = fakeBoat({
    exec: () => ({
      status: 200,
      body: { ok: true, exitCode: null, stdout: "", stderr: "", timedOut: true },
    }),
  });
  fake.sandboxes.set("bx_exec0005", ours("basalt-route-scratch-e", "bx_exec0005"));
  const result = await client(fake).exec("bx_exec0005", "sleep 9", { timeoutSeconds: 1 });
  assert.equal(result.exitCode, null);
});

test("a command with a bad sandbox id, an empty text or a timeout outside Boat's range is refused before any request", async () => {
  const fake = fakeBoat();
  const boat = client(fake);
  for (const [id, command, timeoutSeconds] of [
    ["bx_../../x", "true", 30],
    ["bx_ok000001", "", 30],
    ["bx_ok000001", "true", 0],
    ["bx_ok000001", "true", 601],
    ["bx_ok000001", "true", 2.5],
  ] as const) {
    const error = await execFailure(boat.exec(id, command, { timeoutSeconds }));
    assert.equal(error.code, "boat_props_refused");
  }
  assert.equal(fake.seen.length, 0);
});

test("a public IPv4 excludes private, shared, loopback and link-local ranges", () => {
  assert.equal(isPublicIPv4(ipv4), true);
  for (const value of [
    "10.1.2.3",
    "172.20.0.1",
    "192.168.0.1",
    "100.100.0.1",
    "127.0.0.1",
    "169.254.1.1",
    "0.0.0.0",
    "224.0.0.1",
    "256.1.1.1",
    ipv6,
    null,
  ])
    assert.equal(isPublicIPv4(value), false, String(value));
});

test("a destroy-only client finds, reads and deletes a machine Boat stopped at its cap, and refuses everything else before it sends", async () => {
  const fake = fakeBoat();
  fake.sandboxes.set(
    "bx_stopped01",
    ours("basalt-route-scratch-run7-1", "bx_stopped01", { state: "archived" }),
  );
  let now = 0;
  const boat = boatClient({
    fetch: fake.fetch,
    token: () => token,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    destroyOnly: true,
  });
  // The destroy step's own work: the machine is stopped, and all of it still reaches it.
  assert.equal((await boat.findByName("basalt-route-scratch-run7-1"))?.sandboxId, "bx_stopped01");
  assert.equal((await boat.read("bx_stopped01"))?.state, "archived");
  await boat.remove("bx_stopped01");
  assert.equal(await boat.remaining(), 0);
  assert.equal(await boat.sweep(), 0);
  // A list, a read, a delete and its operation: what a stopped machine still answers.
  const destroySent = ({ method, path }: { method: string; path: string }) =>
    (method === "GET" &&
      /^\/api\/v1\/(?:sandboxes(?:\/bx_[a-z0-9]+)?(?:\?.*)?|deletion-operations\/.+)$/u.test(
        path,
      )) ||
    (method === "DELETE" && /^\/api\/v1\/sandboxes\/bx_[a-z0-9]+$/u.test(path));
  const onlyDestroySent = () => fake.seen.every(destroySent);
  assert.ok(onlyDestroySent());
  // Every other method, today's or one added later, is refused, and sends only what a destroy may:
  // a failed create still looks its name up, to delete what it may have left.
  const destroySide = new Set(["findByName", "read", "ownMachine", "remove", "remaining", "sweep"]);
  const args: Record<string, unknown[]> = {
    exec: ["bx_stopped01", "true", { timeoutSeconds: 30 }],
    create: [{ name: "basalt-route-scratch-run7-2", setupScript }],
  };
  for (const [name, method] of Object.entries(boat)) {
    if (destroySide.has(name)) continue;
    await assert.rejects(
      (async () =>
        (method as (...input: unknown[]) => unknown)(...(args[name] ?? ["bx_stopped01"])))(),
      name,
    );
    assert.ok(onlyDestroySent(), `${name} sent only what a destroy may`);
  }
});

test("a new machine's id is handed over the moment Boat accepts it, and a failed hand-over deletes the machine", async () => {
  const fake = fakeBoat();
  const told: string[] = [];
  const handing = (onCreated: (id: string) => Promise<void>) => {
    let now = 0;
    return boatClient({
      fetch: fake.fetch,
      token: () => token,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      onCreated,
    });
  };
  const machine = await handing(async (id) => {
    told.push(id);
  }).create({ name: "basalt-route-scratch-run8-1", setupScript });
  assert.deepEqual(told, [machine.sandboxId]);
  await failure(
    handing(async () => {
      throw new Error("disk full");
    }).create({ name: "basalt-route-scratch-run8-2", setupScript }),
  );
  assert.ok(
    ![...fake.sandboxes.values()].some((sandbox) => sandbox.name === "basalt-route-scratch-run8-2"),
    "the machine whose id could not be kept is deleted",
  );
});

test("a machine is read by id in any state, gone only once Boat answers not found, and never one without this test's label", async () => {
  const fake = fakeBoat();
  fake.sandboxes.set(
    "bx_stopped02",
    ours("basalt-route-scratch-run9-1", "bx_stopped02", { state: "archived" }),
  );
  fake.sandboxes.set("bx_foreign01", {
    ...ours("someone-else", "bx_foreign01"),
    labels: { team: "x" },
  });
  const boat = client(fake);
  assert.deepEqual(await boat.ownMachine("bx_stopped02"), { state: "archived" });
  assert.equal(await boat.ownMachine("bx_missing01"), undefined);
  // Boat reports a cancelled machine once without its labels, then answers not found: gone.
  fake.sandboxes.set("bx_cancel01", { id: "bx_cancel01", name: "x", state: "cancelled", ip: null });
  assert.equal(await boat.ownMachine("bx_cancel01"), undefined);
  assert.equal((await failure(boat.ownMachine("bx_foreign01"))).code, "boat_props_refused");
  assert.equal((await failure(boat.ownMachine("../x"))).code, "boat_props_refused");
});

test("each client is built as the run builds it: the provider records ids or only deletes, the sweep only deletes, the probe records", async () => {
  const runnerTemp = await mkdtemp(join(tmpdir(), "route-scratch-clients-"));
  try {
    const fake = fakeBoat();
    const made = await providerBoat({ token, mode: "run", runnerTemp }, fake.fetch).create({
      name: "basalt-route-scratch-run9-2",
      setupScript,
    });
    const probed = await probeBoat(token, runnerTemp, fake.fetch).create({
      name: "basalt-route-scratch-run9-3",
      setupScript,
    });
    assert.deepEqual(await recordedMachines(runnerTemp), [
      { id: made.sandboxId, name: "basalt-route-scratch-run9-2" },
      { id: probed.sandboxId, name: "basalt-route-scratch-run9-3" },
    ]);
    for (const destroyOnly of [
      providerBoat({ token, mode: "destroy", runnerTemp }, fake.fetch),
      sweepBoat(token, fake.fetch),
    ])
      assert.equal(
        (await failure(destroyOnly.exec(made.sandboxId, "true", { timeoutSeconds: 30 }))).code,
        "boat_destroy_refused",
      );
    // Without a runner folder the id can't be kept: the create fails and leaves no machine.
    await failure(
      providerBoat({ token, mode: "run", runnerTemp: "" }, fake.fetch).create({
        name: "basalt-route-scratch-run9-4",
        setupScript,
      }),
    );
    assert.ok(
      ![...fake.sandboxes.values()].some(
        (sandbox) => sandbox.name === "basalt-route-scratch-run9-4",
      ),
    );
  } finally {
    await rm(runnerTemp, { recursive: true, force: true });
  }
});

test("the id is handed over before the wait for an address, so a machine that never gets ready is still on record", async () => {
  const told: string[] = [];
  let now = 0;
  const boat = boatClient({
    fetch: fakeBoat({ readyAfter: 1_000_000 }).fetch,
    token: () => token,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    onCreated: async (id) => {
      told.push(id);
    },
  });
  assert.equal(
    (await failure(boat.create({ name: "basalt-route-scratch-run9-5", setupScript }))).code,
    "boat_machine_not_ready",
  );
  assert.equal(told.length, 1, "the id was on record before the machine was given up");
});

test("the destroy finds a stopped machine the label list hides, by its recorded id, says it was stopped, and deletes it", async () => {
  const runnerTemp = await mkdtemp(join(tmpdir(), "route-scratch-destroy-"));
  try {
    const fake = fakeBoat({ listHidesStopped: true });
    const name = "basalt-route-scratch-77-1";
    fake.sandboxes.set("bx_hidden001", ours(name, "bx_hidden001", { state: "archived" }));
    // A real run's order: the probe step records its machine before the run step records its own.
    // The probe's machine is the final sweep's, never the destroy's, even when Boat still holds it.
    fake.sandboxes.set("bx_probe0002", ours(`${name}-probe`, "bx_probe0002"));
    await recordMachine(runnerTemp, "bx_probe0002", `${name}-probe`);
    await recordMachine(runnerTemp, "bx_hidden001", name);
    const exit = await exitStage(
      "test-route-scratch-2",
      "destroy",
      {
        BOAT_API_TOKEN: token,
        RUNNER_TEMP: runnerTemp,
        GITHUB_RUN_ID: "77",
        GITHUB_RUN_ATTEMPT: "1",
      },
      fake.fetch,
    );
    assert.ok(exit);
    const lines: string[] = [];
    await exit.reachedByDestroy((line) => lines.push(line));
    assert.deepEqual(lines, [JSON.stringify({ machineWhenTheDestroyReachedIt: "stopped" })]);
    assert.equal(
      await exit.outside.remains(),
      true,
      "a list that hides it does not read it as gone",
    );
    await exit.outside.remove();
    assert.equal(fake.sandboxes.has("bx_hidden001"), false);
    assert.equal(await exit.outside.remains(), false);
    assert.equal(
      fake.sandboxes.has("bx_probe0002"),
      true,
      "the destroy left the probe's machine alone",
    );
    assert.ok(fake.seen.every(({ method }) => method === "GET" || method === "DELETE"));
  } finally {
    await rm(runnerTemp, { recursive: true, force: true });
  }
});

test("the sweep step deletes a probe machine the label list hides, by the id the job recorded", async () => {
  const runnerTemp = await mkdtemp(join(tmpdir(), "route-scratch-sweep-step-"));
  try {
    const fake = fakeBoat({ listHidesStopped: true });
    fake.sandboxes.set(
      "bx_probe0003",
      ours("basalt-route-scratch-78-1-probe", "bx_probe0003", { state: "archived" }),
    );
    await recordMachine(runnerTemp, "bx_probe0003", "basalt-route-scratch-78-1-probe");
    const lines: string[] = [];
    assert.equal(
      await sweepStep(sweepBoat(token, fake.fetch), runnerTemp, (line) => lines.push(line)),
      true,
    );
    assert.equal(fake.sandboxes.has("bx_probe0003"), false);
    assert.equal(JSON.parse(lines.at(-1)!).left, "none");
  } finally {
    await rm(runnerTemp, { recursive: true, force: true });
  }
});
