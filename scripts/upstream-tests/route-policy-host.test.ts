import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Effect, Redacted } from "effect";
import { openEnvelope } from "../../src/pool/token.ts";

const implementation = new URL(
  "../../.upstream/apps/hosted/server/src/implementation/",
  import.meta.url,
);

test("loading the route rules module starts no timer, so the Worker can boot it", async () => {
  // Watches timer creation without changing any of it; a Worker refuses a timer at load.
  let timers = 0;
  const watch = createHook({
    init: (_id, type) => {
      if (type === "Timeout") timers++;
    },
  }).enable();
  try {
    AbortSignal.timeout(60_000);
    assert.equal(timers, 1, "the watch sees an AbortSignal timer");
    timers = 0;
    await import(new URL("route-policies.ts", implementation).href);
    await import(new URL("route-policy-handlers.ts", implementation).href);
  } finally {
    watch.disable();
  }
  assert.equal(timers, 0);
});

test("the route gateway is reached at the pool backend the host injects", async () => {
  const { routeGatewayWire } = (await import(
    new URL("route-policies.ts", implementation).href
  )) as typeof import("../../.upstream/apps/hosted/server/src/implementation/route-policies.ts");
  const { PoolUsageBackend } = (await import(
    new URL("../contracts/pool-usage.ts", implementation).href
  )) as typeof import("../../.upstream/apps/hosted/server/src/contracts/pool-usage.ts");
  const key = "cd".repeat(32);
  // A real gateway stand-in on loopback: the wire's own fetch reaches it unchanged.
  const seen: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const { envelope } = JSON.parse(body) as { envelope: string };
      void openEnvelope(key, "sbra1", envelope)
        .catch(() => undefined)
        .then((claims) => {
          seen.push(`${request.url} ${claims === undefined ? "unsigned" : "signed"}`);
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ reading: { state: "off" } }));
        });
    });
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  try {
    const { port } = server.address() as AddressInfo;
    const wire = await Effect.runPromise(
      routeGatewayWire.pipe(
        Effect.provideService(PoolUsageBackend, {
          key: Redacted.make(key),
          origin: `http://127.0.0.1:${port}`,
        }),
      ),
    );
    assert.ok(wire, "an injected backend is enough; no environment setting is needed");
    await wire(
      "reading",
      { routeId: "rt_abcdefghijklmnopqrstuvwxyz", organization: "org-a", account: "acc_device1" },
      { signal: new AbortController().signal, deadline: Date.now() + 10_000 },
    );
  } finally {
    await new Promise((closed) => server.close(closed));
  }
  assert.deepEqual(seen, ["/route/v1/acquisitions signed"]);
});

const claims = {
  routeId: "rt_abcdefghijklmnopqrstuvwxyz",
  organization: "org-a",
  account: "acc_device1",
};
const fast = () => ({ signal: new AbortController().signal, deadline: Date.now() + 1_000 });
const timedOut = () =>
  Object.assign(new Error("timeout"), {
    receipt: { phase: "request", errorClass: "transport", retryable: true },
  });
/** A gateway stand-in: the select may fail after it landed, as a cold start past the host's wait does. */
const gateway = (behaviour: {
  select: "ok" | "timeout-landed" | "timeout-lost" | "refused";
  exits?: "ok" | "fails";
}) => {
  const calls: string[] = [];
  let held: { exitId: string | null; whenDown: "stop" | "direct" } = {
    exitId: null,
    whenDown: "stop",
  };
  const wire = (async (action: string, body: Record<string, unknown>) => {
    calls.push(action);
    if (action === "select") {
      if (behaviour.select === "refused")
        throw Object.assign(new Error("refused"), {
          receipt: { phase: "request", errorClass: "home_rejected", retryable: false },
        });
      if (behaviour.select !== "timeout-lost")
        held = {
          exitId: body.exitId as string | null,
          whenDown: body.whenDown as "stop" | "direct",
        };
      if (behaviour.select !== "ok") throw timedOut();
      return { reading: { whenDown: held.whenDown } };
    }
    if (behaviour.exits === "fails") throw timedOut();
    return { exits: [], selected: held };
  }) as never;
  return { wire, calls };
};

test("a select that timed out but landed is confirmed by reading the gateway back", async () => {
  const { confirmedSelect } = (await import(
    new URL("route-policies.ts", implementation).href
  )) as typeof import("../../.upstream/apps/hosted/server/src/implementation/route-policies.ts");
  const steps = { select: fast, read: fast };
  const want = { exitId: "exit-1", whenDown: "stop" as const };
  const landed = gateway({ select: "timeout-landed" });
  assert.equal(await confirmedSelect(landed.wire, claims, want, steps), "stop");
  assert.deepEqual(landed.calls, ["select", "exits"]);
  const lost = gateway({ select: "timeout-lost" });
  await assert.rejects(confirmedSelect(lost.wire, claims, want, steps));
  const unreadable = gateway({ select: "timeout-landed", exits: "fails" });
  await assert.rejects(confirmedSelect(unreadable.wire, claims, want, steps));
  const refused = gateway({ select: "refused" });
  await assert.rejects(confirmedSelect(refused.wire, claims, want, steps));
  assert.deepEqual(refused.calls, ["select"]);
  const ok = gateway({ select: "ok" });
  assert.equal(await confirmedSelect(ok.wire, claims, want, steps), "stop");
  assert.deepEqual(ok.calls, ["select"]);
});

test("joining and selecting may wait for a cold gateway; reads do not", async () => {
  const { routeStepTimeoutMs, routeAcquisitionRegistration } = (await import(
    new URL("route-acquisition.ts", implementation).href
  )) as typeof import("../../.upstream/apps/hosted/server/src/implementation/route-acquisition.ts");
  assert.ok(routeStepTimeoutMs >= 40_000);
  const { Crypto, Option } = await import("effect");
  const [registration] = await Effect.runPromise(
    routeAcquisitionRegistration(
      Option.some(Redacted.make("ab".repeat(32))),
      "https://pool.example",
      {
        app: "app_tailscale",
      },
    ).pipe(
      Effect.provideService(
        Crypto.Crypto,
        Crypto.make({
          randomBytes: (size) => new Uint8Array(size),
          digest: (_algorithm, data) =>
            Effect.succeed(new Uint8Array(createHash("sha256").update(data).digest())),
        }),
      ),
    ),
  );
  assert.equal(registration?.stepTimeoutMs, routeStepTimeoutMs);
});

test("plugin-called credentials are keyed by the identity their accounts are stored under", async () => {
  const { pluginCredentials } = (await import(
    new URL("route-policies.ts", implementation).href
  )) as typeof import("../../.upstream/apps/hosted/server/src/implementation/route-policies.ts");
  const { acquisitionProviders } = (await import(
    new URL("pool-provider-definitions.ts", implementation).href
  )) as typeof import("../../.upstream/apps/hosted/server/src/implementation/pool-provider-definitions.ts");
  const { providerDeclaration } = await import("../../.upstream/packages/apps/src/host.ts");
  const { identifyProvider } = await import("../../.upstream/packages/sdk/src/core.ts");
  const { Crypto } = await import("effect");
  const crypto = Crypto.make({
    randomBytes: (size) => new Uint8Array(size),
    digest: (_algorithm, data) =>
      Effect.succeed(new Uint8Array(createHash("sha256").update(data).digest())),
  });
  const identity = (lab: "gemini" | "jev") =>
    Effect.runPromise(
      providerDeclaration(acquisitionProviders[lab]).pipe(
        Effect.flatMap((definition) => identifyProvider(definition, crypto)),
      ),
    );
  const named = await Effect.runPromise(pluginCredentials);
  const gemini = await identity("gemini");
  const jev = await identity("jev");
  assert.equal(named.get(`${gemini.identity} geminiCli`), "Gemini CLI");
  // Accounts stored under the identity earlier versions derived are named too.
  assert.equal(named.get(`${gemini.legacy} geminiCli`), "Gemini CLI");
  // TypeSafe's calls are proven to go through the route, so routing stops none of them.
  assert.equal(named.has(`${jev.identity} apiKey`), false);
  assert.equal(named.has(`${jev.legacy} apiKey`), false);
  assert.equal(named.size, new Set([gemini.identity, gemini.legacy]).size);
  // No other provider's API key is named, though it shares TypeSafe's method.
  const openai = (
    await Effect.runPromise(
      providerDeclaration(acquisitionProviders.openai).pipe(
        Effect.flatMap((definition) => identifyProvider(definition, crypto)),
      ),
    )
  ).identity;
  assert.equal(named.has(`${openai} apiKey`), false);
});

test("a selected exit missing from the list still shows, offline, under its last known name", async () => {
  const { selectedExit } = (await import(
    new URL("route-policies.ts", implementation).href
  )) as typeof import("../../.upstream/apps/hosted/server/src/implementation/route-policies.ts");
  const reading = {
    state: "down",
    reason: "route_exit_missing",
    exitName: "exit-node-a",
    path: "unknown",
    relayRegion: null,
    checkedAt: 1,
    whenDown: "stop",
    tailnet: null,
    since: 1,
    deviceName: null,
    deviceId: null,
    keyExpiry: null,
  } as const;
  const listed = { id: "n1", name: "exit-node-a", online: true, lastSeen: null };
  const selected = (exitId: string | null, exits = [listed]) => ({
    exits,
    selected: { exitId, whenDown: "stop" as const },
  });
  assert.deepEqual(selectedExit(selected("n1"), reading), listed);
  assert.deepEqual(selectedExit(selected("n1", []), reading), {
    id: "n1",
    name: "exit-node-a",
    online: false,
    lastSeen: null,
  });
  assert.deepEqual(selectedExit(selected("n2", []), { ...reading, exitName: null }), {
    id: "n2",
    name: "n2",
    online: false,
    lastSeen: null,
  });
  assert.equal(selectedExit(selected(null), reading), null);
  // A failed exits read leaves no selection to show: the gateway holds it and the reading has
  // only a name.
  assert.equal(selectedExit(undefined, reading), null);
});

test("a failed exits read lists no exits and no exit, keeping the reading; an empty read lists []", async () => {
  const { offeredExits } = (await import(
    new URL("route-policies.ts", implementation).href
  )) as typeof import("../../.upstream/apps/hosted/server/src/implementation/route-policies.ts");
  const reading = {
    state: "active",
    reason: null,
    exitName: "exit-node-a",
    path: "direct",
    relayRegion: null,
    checkedAt: 1,
    whenDown: "direct",
    tailnet: null,
    since: 1,
    deviceName: null,
    deviceId: null,
    keyExpiry: null,
  } as const;
  assert.deepEqual(offeredExits(undefined, reading), {
    exit: null,
    whenDown: "direct",
    exits: null,
  });
  assert.deepEqual(
    offeredExits({ exits: [], selected: { exitId: null, whenDown: "stop" } }, reading),
    { exit: null, whenDown: "stop", exits: [] },
  );
});
