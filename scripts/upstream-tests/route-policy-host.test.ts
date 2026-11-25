import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Effect, Redacted } from "effect";
import { openEnvelope } from "../../src/pool/token.ts";

const implementation = new URL(
  "../../.upstream/apps/hosted/server/src/implementation/",
  import.meta.url,
);

test("loading the route rules module starts no timer, so the Worker can boot it", async () => {
  const timeout = AbortSignal.timeout;
  let started = 0;
  AbortSignal.timeout = (ms: number) => {
    started++;
    return timeout.call(AbortSignal, ms);
  };
  try {
    await import(new URL("route-policies.ts", implementation).href);
    await import(new URL("route-policy-handlers.ts", implementation).href);
  } finally {
    AbortSignal.timeout = timeout;
  }
  assert.equal(started, 0);
});

test("the route gateway is reached at the pool backend the host injects", async () => {
  const { routeGatewayWire } = (await import(
    new URL("route-policies.ts", implementation).href
  )) as typeof import("../../.upstream/apps/hosted/server/src/implementation/route-policies.ts");
  const { PoolUsageBackend } = (await import(
    new URL("../contracts/pool-usage.ts", implementation).href
  )) as typeof import("../../.upstream/apps/hosted/server/src/contracts/pool-usage.ts");
  const key = "cd".repeat(32);
  const wire = await Effect.runPromise(
    routeGatewayWire.pipe(
      Effect.provideService(PoolUsageBackend, {
        key: Redacted.make(key),
        origin: "https://pool.example.invalid",
      }),
    ),
  );
  assert.ok(wire, "an injected backend is enough; no environment setting is needed");
  const fetch = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push(String(input));
    const { envelope } = JSON.parse(String(init?.body)) as { envelope: string };
    assert.ok(await openEnvelope(key, "sbra1", envelope));
    return Response.json({ reading: { state: "off" } });
  }) as typeof globalThis.fetch;
  try {
    await wire(
      "reading",
      { routeId: "rt_abcdefghijklmnopqrstuvwxyz", organization: "org-a", account: "acc_device1" },
      { signal: new AbortController().signal, deadline: Date.now() + 10_000 },
    );
  } finally {
    globalThis.fetch = fetch;
  }
  assert.deepEqual(seen, ["https://pool.example.invalid/route/v1/acquisitions"]);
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
