import assert from "node:assert/strict";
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
