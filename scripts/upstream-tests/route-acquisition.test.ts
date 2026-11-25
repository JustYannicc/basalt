import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Crypto, Effect, Option, Redacted } from "effect";
import { defineProvider, interactive } from "../../.upstream/packages/apps/src/index.ts";
import { providerDeclaration } from "../../.upstream/packages/apps/src/host.ts";
import {
  identifyProvider,
  type AccountAcquisitionAccountContext,
  type AccountAcquisitionContext,
  type AccountId,
  type OwnerId,
  type ProviderId,
} from "../../.upstream/packages/sdk/src/core.ts";
import { makeAcquisitionRegistry } from "../../.upstream/packages/sdk/src/implementation/account-acquisition-registry.ts";
import {
  routeAcquisitionRegistration,
  routeAccountCalls,
  tailnetDevice,
} from "../../.upstream/apps/hosted/server/src/implementation/route-acquisition.ts";
import { openEnvelope } from "../../src/pool/token.ts";
import { failing } from "./route-driver-view.ts";

const signingKey = "ab".repeat(32);
const crypto = Crypto.make({
  randomBytes: (size) => new Uint8Array(size),
  digest: (_algorithm, data) =>
    Effect.succeed(new Uint8Array(createHash("sha256").update(data).digest())),
});
const reading = (fields: Record<string, unknown> = {}) => ({
  state: "active",
  reason: null,
  exitName: "home-exit",
  path: "direct",
  relayRegion: null,
  checkedAt: 0,
  whenDown: "stop",
  tailnet: "example-tailnet",
  ...fields,
});

/**
 * The receiver stand-in: it opens every envelope with the signing key, as the Basalt Worker does,
 * records the claims, and answers from a script. Status answers waiting once, then connected.
 */
const receiver = (script: { tailnet?: string | null; refuse?: boolean; reading?: object } = {}) => {
  const seen: Record<string, unknown>[] = [];
  const polls = new Map<string, number>();
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, "/route/v1/acquisitions");
    const { envelope } = JSON.parse(String(init?.body)) as { envelope: string };
    const claims = (await openEnvelope(signingKey, "sbra1", envelope)) as Record<string, unknown>;
    assert.ok(claims, "the envelope is signed with the pool signing key");
    assert.ok(Number(claims.expiresAt) - Number(claims.at) <= 30_000);
    seen.push(claims);
    if (script.refuse) return Response.json({ error: "route_not_permitted" }, { status: 403 });
    const routeId = String(claims.routeId);
    switch (claims.action) {
      case "start":
        return Response.json({ url: "https://login.example.invalid/a/test", expiresAt: 1_000 });
      case "status": {
        const count = (polls.get(routeId) ?? 0) + 1;
        polls.set(routeId, count);
        return Response.json(
          count === 1
            ? { state: "waiting" }
            : {
                state: "connected",
                tailnet: script.tailnet === undefined ? "example-tailnet" : script.tailnet,
              },
        );
      }
      case "check":
      case "reading":
      case "select":
        return Response.json({ reading: reading(script.reading as Record<string, unknown>) });
      case "exits":
        return Response.json({
          exits: [{ id: "exit-1", name: "home-exit", online: true }],
          selected: { exitId: "exit-1", whenDown: "stop" },
        });
      default:
        return Response.json({});
    }
  };
  return { seen, fetch: fetch as typeof globalThis.fetch };
};

const registrationFor = async (fake: ReturnType<typeof receiver>) => {
  const [registration] = await Effect.runPromise(
    routeAcquisitionRegistration(Option.some(Redacted.make(signingKey)), "https://pool.example", {
      app: "app_tailscale",
      fetch: fake.fetch,
    }).pipe(Effect.provideService(Crypto.Crypto, crypto)),
  );
  assert.ok(registration);
  return registration;
};
const driverFor = async (fake: ReturnType<typeof receiver>) => ({
  driver: failing((await registrationFor(fake)).driver),
});
const owner = "organization:org-a" as OwnerId;
const provider = "provider" as ProviderId;
const context: AccountAcquisitionContext = {
  actor: "user-a",
  owner,
  provider,
  method: "device",
  operation: "op-1",
  deadline: Date.now() + 60_000,
  signal: new AbortController().signal,
  fetch: globalThis.fetch,
};
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const saved = (routeId: string, account = "acc_device1"): AccountAcquisitionAccountContext => ({
  ...context,
  actor: undefined,
  binding: {
    account: account as AccountId,
    owner,
    provider,
    method: "device",
    driver: "basalt-route",
    driverRevision: "route-v1",
    generation: 1,
    revision: "r1",
    removal: null,
  },
  reference: Redacted.make(routeId),
});

test("the Tailscale app's device method resolves to the route driver by provider identity", async () => {
  const registration = await registrationFor(receiver());
  // The catalog package declares its own copy; identity ignores labels and hosts, not the name.
  const declared = defineProvider({
    name: "Tailnet device",
    auth: { device: interactive({ label: "Tailscale", acquisition: "host" }) },
  });
  const app = await run(
    providerDeclaration(declared).pipe(
      Effect.flatMap((definition) => identifyProvider(definition, crypto)),
    ),
  );
  const host = await run(
    providerDeclaration(tailnetDevice).pipe(
      Effect.flatMap((definition) => identifyProvider(definition, crypto)),
    ),
  );
  assert.equal(app.identity, host.identity);
  const registry = await run(makeAcquisitionRegistry([registration]));
  const found = registry.current(app.identity, "device");
  assert.equal(found?.driver.id, "basalt-route");
  assert.equal(found?.exposeHostReference, true);
  assert.equal(registry.current(app.identity, "oauth"), undefined);
});

test("start, waiting, connected gives an account whose ref is the route id, and a second run a second route", async () => {
  const fake = receiver();
  const { driver } = await driverFor(fake);
  const first = await run(driver.start(context));
  assert.match(first.session, /^rt_[a-z2-7]{26}$/u);
  assert.equal(first.url, "https://login.example.invalid/a/test");
  assert.match(String(first.message), /Nothing joins your tailnet until you approve it/u);
  assert.deepEqual(await run(driver.status(context, { session: first.session })), {
    state: "waiting",
  });
  assert.deepEqual(await run(driver.status(context, { session: first.session })), {
    state: "connected",
    ref: first.session,
    accountInfo: { displayName: "example-tailnet" },
  });
  const second = await run(driver.start(context));
  assert.notEqual(second.session, first.session);
  assert.deepEqual(
    fake.seen
      .filter((claims) => claims.action === "start")
      .map((claims) => [claims.owner, claims.app]),
    [
      ["org/org-a/user/user-a", "app_tailscale"],
      ["org/org-a/user/user-a", "app_tailscale"],
    ],
  );
});

test("a tailnet control does not name falls back to a plain label", async () => {
  const { driver } = await driverFor(receiver({ tailnet: null }));
  const started = await run(driver.start(context));
  await run(driver.status(context, { session: started.session }));
  const connected = await run(driver.status(context, { session: started.session }));
  assert.deepEqual(connected, {
    state: "connected",
    ref: started.session,
    accountInfo: { displayName: "Tailnet device" },
  });
});

test("steps on a saved account carry the organization and account, never a person", async () => {
  const fake = receiver();
  const { driver } = await driverFor(fake);
  const routeId = "rt_abcdefghijklmnopqrstuvwxyz";
  await run(driver.remove(saved(routeId)));
  const checked = await run(driver.check!(saved(routeId)));
  assert.deepEqual(checked, { accountInfo: { displayName: "example-tailnet" } });
  const calls = routeAccountCalls(
    (
      await import("../../.upstream/apps/hosted/server/src/implementation/route-acquisition.ts")
    ).routeWire({
      origin: "https://pool.example",
      signingKey: Redacted.make(signingKey),
      fetch: fake.fetch,
    }),
    saved(routeId),
  );
  assert.equal((await calls.exits()).selected.exitId, "exit-1");
  await calls.select(null, "stop");
  for (const claims of fake.seen) {
    assert.equal(claims.routeId, routeId);
    assert.equal(claims.organization, "org-a");
    assert.equal(claims.account, "acc_device1");
    assert.equal(claims.owner, undefined);
  }
  assert.deepEqual(
    fake.seen.map((claims) => claims.action),
    ["remove", "check", "exits", "select"],
  );
  assert.deepEqual(fake.seen.at(-1), { ...fake.seen.at(-1), exitId: null, whenDown: "stop" });
});

test("a node that needs signing in again fails its check as unauthorized", async () => {
  const { driver } = await driverFor(
    receiver({ reading: { state: "needs_login", reason: "route_key_expired" } }),
  );
  const failure = await Effect.runPromise(
    Effect.flip(driver.check!(saved("rt_abcdefghijklmnopqrstuvwxyz"))),
  );
  assert.equal((failure as { reason?: string }).reason, "unauthorized");
});

test("signing in again keeps the route, and cancelling it never disconnects the saved device", async () => {
  const fake = receiver();
  const { driver } = await driverFor(fake);
  const routeId = "rt_abcdefghijklmnopqrstuvwxyz";
  const again = await run(driver.start(context, saved(routeId)));
  assert.equal(again.session, `${routeId}~again`);
  await run(driver.cancel(context, { session: again.session }));
  assert.deepEqual(
    fake.seen.map((claims) => [claims.action, claims.routeId]),
    [["start", routeId]],
  );
  await run(driver.status(context, { session: again.session }));
  assert.deepEqual(await run(driver.status(context, { session: again.session })), {
    state: "connected",
    ref: routeId,
    accountInfo: { displayName: "example-tailnet" },
  });
  const fresh = await run(driver.start(context));
  await run(driver.cancel(context, { session: fresh.session }));
  assert.deepEqual(fake.seen.at(-1)?.action, "cancel");
  assert.equal(fake.seen.at(-1)?.routeId, fresh.session);
});

test("a malformed request is not retried and a reply of the wrong shape fails closed", async () => {
  const answering = (body: unknown, status = 200) =>
    routeAcquisitionRegistration(Option.some(Redacted.make(signingKey)), "https://pool.example", {
      app: "app_tailscale",
      fetch: (async () => Response.json(body, { status })) as typeof globalThis.fetch,
    }).pipe(Effect.provideService(Crypto.Crypto, crypto));
  const receipt = async (body: unknown, status?: number) => {
    const [registration] = await Effect.runPromise(answering(body, status));
    const failure = (await Effect.runPromise(
      Effect.flip(failing(registration!.driver).start(context)),
    )) as {
      receipt?: { errorClass: string; retryable: boolean };
    };
    return failure.receipt;
  };
  assert.deepEqual(await receipt({ error: "bad_request" }, 400), {
    phase: "request",
    errorClass: "invalid_response",
    retryable: false,
  });
  assert.deepEqual(await receipt({ error: "route_gateway_unavailable" }, 503), {
    phase: "request",
    errorClass: "home_unavailable",
    retryable: true,
  });
  assert.deepEqual(await receipt({ unexpected: true }), {
    phase: "request",
    errorClass: "invalid_response",
    retryable: true,
  });
});

test("a refused step fails closed with a receipt and no route names", async () => {
  const { driver } = await driverFor(receiver({ refuse: true }));
  const failure = (await Effect.runPromise(Effect.flip(driver.start(context)))) as Error & {
    _tag: string;
    receipt?: { errorClass: string; retryable: boolean };
  };
  assert.equal(failure._tag, "InteractiveConnectionFailed");
  assert.deepEqual(failure.receipt, {
    phase: "request",
    errorClass: "home_rejected",
    retryable: false,
  });
});

test("a session or reference that is not a route id is refused before anything is sent", async () => {
  const fake = receiver();
  const { driver } = await driverFor(fake);
  await assert.rejects(Effect.runPromise(driver.status(context, { session: "not-a-route" })));
  await assert.rejects(Effect.runPromise(driver.remove(saved("not-a-route"))));
  await assert.rejects(Effect.runPromise(driver.start({ ...context, actor: undefined })));
  assert.deepEqual(fake.seen, []);
});

test("without the signing key the method stays declared but unregistered", async () => {
  const none = await Effect.runPromise(
    routeAcquisitionRegistration(Option.none(), "https://pool.example", {
      app: "app_tailscale",
    }).pipe(Effect.provideService(Crypto.Crypto, crypto)),
  );
  assert.deepEqual(none, []);
});

test("the tools service and the Basalt Worker keep byte-identical wire contracts", () => {
  const carried = readFileSync(
    new URL(
      "../../.upstream/apps/hosted/server/src/implementation/route-acquisition-contract.ts",
      import.meta.url,
    ),
  );
  // The bytes the integrator fixed for both sides (interface change 20).
  assert.equal(
    createHash("sha256").update(carried).digest("hex"),
    "1313cca1ccf5ed9a120781f7cc3074ce5d67c9ba952aba4c0003b064b13e6b5e",
  );
  const worker = new URL("../../src/route/acquisition-contract.ts", import.meta.url);
  let basalt: Buffer;
  try {
    basalt = readFileSync(worker);
  } catch {
    // P2's receiver lands the Worker copy; until then the carried copy is the reference.
    return;
  }
  assert.ok(carried.equals(basalt), "route acquisition contracts differ");
});
