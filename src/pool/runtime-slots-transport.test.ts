import assert from "node:assert/strict";
import { test } from "node:test";
import { BoundSlotDriver } from "./runtime-slots/transport.ts";
import { slotIdentity } from "../../scripts/pool-tests/runtime-slots-fixture.ts";
import {
  knownRuntimeFailureCode,
  runtimeFailureDiagnostic,
  runtimeRouteDiagnostic,
} from "./runtime-route-diagnostic.ts";
import { SlotRefused, type SlotIdentity } from "./runtime-slots/contract.ts";
import { RemoteRuntimeDefect } from "./runtime-slots/request-error.ts";
import { readFailureRead } from "./runtime-fleet/failure-record.ts";

test("a private endpoint transport refusal throws with its closed cause while provider HTTP conflicts pass through", async () => {
  const identity = slotIdentity("candidate");
  let privateFailure = true,
    calls = 0;
  const driver = new BoundSlotDriver(() => ({
    fetch: async () => {
      calls++;
      return new Response("conflict", {
        status: 409,
        headers: privateFailure
          ? {
              "X-Signalbox-Runtime-Failure-Step": "port_dispatch",
              "X-Signalbox-Runtime-Failure-Reason": "transport",
            }
          : {},
      });
    },
  }));
  await assert.rejects(
    driver.fetch(identity, new Request("http://pool/v1/responses"), 8317),
    (error) => {
      assert.deepEqual(runtimeFailureDiagnostic(error, "fleet_forward"), {
        runtimeStep: "port_dispatch",
        runtimeReason: "transport",
      });
      return true;
    },
  );
  assert.equal(calls, 1);
  privateFailure = false;
  const response = await driver.fetch(identity, new Request("http://pool/v1/responses"), 8317);
  assert.equal(response.status, 409);
  assert.equal(await response.text(), "conflict");
  assert.equal(calls, 2);
});

for (const healthDelay of [10, 1_600])
  test(`cold startup gets a separate health lease while health transport still consumes it: ${healthDelay}ms`, async (context) => {
    let now = 0;
    context.mock.method(performance, "now", () => now);
    const identity = slotIdentity("candidate");
    const calls: string[] = [];
    const driver = new BoundSlotDriver(() => ({
      fetch: async (request) => {
        const action = new URL(request.url).pathname;
        calls.push(action);
        now += action === "/start" ? 10_000 : healthDelay;
        return Response.json({ identity, leaseMs: 1_500 });
      },
    }));
    const pending = driver.start(identity, new AbortController().signal);
    if (healthDelay >= 1_500) {
      await assert.rejects(pending, /unhealthy/);
    } else {
      const health = await pending;
      assert.deepEqual(health.identity, identity);
      assert.equal(health.policyLeaseUntil, 11_500);
      assert.ok(health.policyLeaseUntil > now);
    }
    assert.deepEqual(calls, ["/start", "/health"]);
  });

test("a lost start ACK never sends a health read or another start", async () => {
  const calls: string[] = [];
  const driver = new BoundSlotDriver(() => ({
    fetch: async (request) => {
      calls.push(new URL(request.url).pathname);
      throw new Error("Synthetic lost start ACK");
    },
  }));
  await assert.rejects(
    driver.start(slotIdentity("candidate"), new AbortController().signal),
    /lost start ACK/,
  );
  assert.deepEqual(calls, ["/start"]);
});

test("cancellation after the start ACK cannot dispatch the fresh health read", async (context) => {
  const cancelled = new AbortController();
  const calls: string[] = [];
  context.mock.method(performance, "now", () => 0);
  const identity = slotIdentity("candidate");
  const driver = new BoundSlotDriver(() => ({
    fetch: async (request) => {
      calls.push(new URL(request.url).pathname);
      cancelled.abort(new Error("Synthetic caller cancellation"));
      return Response.json({ identity, leaseMs: 1_500 });
    },
  }));
  await assert.rejects(driver.start(identity, cancelled.signal), /caller cancellation/);
  assert.deepEqual(calls, ["/start"]);
});

for (const mismatch of ["start-target", "health-boot"])
  test(`a cold start cannot replace the acknowledged runtime identity: ${mismatch}`, async (context) => {
    context.mock.method(performance, "now", () => 0);
    const identity = slotIdentity("candidate");
    const calls: string[] = [];
    const driver = new BoundSlotDriver(() => ({
      fetch: async (request) => {
        const action = new URL(request.url).pathname;
        calls.push(action);
        return Response.json({
          identity:
            mismatch === "start-target"
              ? slotIdentity("foreign")
              : action === "/health"
                ? { ...identity, bootId: "changed-boot" }
                : identity,
          leaseMs: 1_500,
        });
      },
    }));
    await assert.rejects(driver.start(identity, new AbortController().signal), /identity/);
    assert.deepEqual(calls, mismatch === "start-target" ? ["/start"] : ["/start", "/health"]);
  });

test("cancellation after fresh health completes cannot return a usable lease", async (context) => {
  context.mock.method(performance, "now", () => 0);
  const cancelled = new AbortController();
  const identity = slotIdentity("candidate");
  const calls: string[] = [];
  const driver = new BoundSlotDriver(() => ({
    fetch: async (request) => {
      const action = new URL(request.url).pathname;
      calls.push(action);
      const response = Response.json({ identity, leaseMs: 1_500 });
      if (action === "/health") {
        const read = response.json.bind(response);
        context.mock.method(response, "json", async () => {
          const body: unknown = await read();
          cancelled.abort(new Error("Synthetic cancellation after health completion"));
          return body;
        });
      }
      return response;
    },
  }));
  await assert.rejects(driver.start(identity, cancelled.signal), /after health completion/);
  assert.deepEqual(calls, ["/start", "/health"]);
});

/** An endpoint that answers after `afterMs` with its remaining lease and, from a newer one, its grant. */
const answering = (identity: SlotIdentity, afterMs: number, body: Record<string, number>) =>
  new BoundSlotDriver(() => ({
    fetch: async () => {
      await new Promise((resolve) => setTimeout(resolve, afterMs));
      return Response.json({ identity, ...body });
    },
  }));

test("the recovery and adoption read counts the grant once, as the health read does", async () => {
  const identity = slotIdentity("candidate");
  // The endpoint's read took 600 ms of a 1 000 ms grant: 400 left when it answered.
  const ready = await answering(identity, 600, { leaseMs: 400, grantMs: 1_000 }).ready(
    identity,
    "fingerprint",
    identity.imageInput,
  );
  assert.ok(ready.policyLeaseUntil > performance.now());
  const health = await answering(identity, 600, { leaseMs: 400, grantMs: 1_000 }).health(
    identity,
    AbortSignal.timeout(5_000),
  );
  assert.ok(health.policyLeaseUntil > performance.now());
});

test("the health read carries the cell's signals and CPU reading across the binding, and drops what isn't closed", async () => {
  const identity = slotIdentity("candidate");
  const reading = (body: Record<string, unknown>) =>
    new BoundSlotDriver(() => ({
      fetch: async () => Response.json({ identity, leaseMs: 1_000, ...body }),
    })).health(identity, AbortSignal.timeout(5_000));
  const ready = { flips: 2, lapses: 0, stalls: null };
  const cpu = { home_ms: 21_000, window: 3 };
  const carried = await reading({ ready, cpuLastMinute: cpu });
  assert.deepEqual(carried.ready, ready);
  assert.deepEqual(carried.cpuLastMinute, cpu);
  const older = await reading({});
  assert.equal("ready" in older || "cpuLastMinute" in older, false);
  const malformed = await reading({ ready: "degraded", cpuLastMinute: { home_ms: -1 } });
  assert.equal("ready" in malformed || "cpuLastMinute" in malformed, false);
  assert.deepEqual(malformed.identity, identity);
});

test("an older endpoint's answer without its grant is counted from its remaining lease, as before", async () => {
  const identity = slotIdentity("candidate");
  const begun = performance.now();
  const health = await answering(identity, 0, { leaseMs: 400 }).health(
    identity,
    AbortSignal.timeout(5_000),
  );
  assert.ok(health.policyLeaseUntil - begun <= 400 + 50);
  await assert.rejects(
    answering(identity, 600, { leaseMs: 400 }).health(identity, AbortSignal.timeout(5_000)),
    SlotRefused,
  );
});

test("a refusal whose reason this code doesn't know, as code before controller_code meets it, is an uncertain refusal with no diagnostic, never a defect, and a failure read carrying it is dropped", async () => {
  const identity = slotIdentity("candidate");
  // A reason from later code: closed values this code lacks, as slot_controller_code to older code.
  const later = "slot_later_reason";
  const driver = new BoundSlotDriver(() => ({
    fetch: async () =>
      Response.json(
        { error: "runtime-refused", reason: `runtime_endpoint_route_${later}` },
        {
          status: 409,
          headers: {
            "X-Signalbox-Runtime-Failure-Step": "endpoint_route",
            "X-Signalbox-Runtime-Failure-Reason": later,
          },
        },
      ),
  }));
  const envelope = "signed-by-other-code";
  await assert.rejects(driver.attest(identity, envelope), (error) => {
    assert.ok(error instanceof SlotRefused, "a refusal, not a defect");
    assert.ok(!(error instanceof RemoteRuntimeDefect));
    assert.equal(error.reason, "uncertain");
    assert.equal(runtimeRouteDiagnostic(error), undefined, "no diagnostic it can't read");
    return true;
  });
  // A row's failure record that carries it is dropped by this reader, never a failed decode.
  assert.equal(readFailureRead({ at: 0, step: "endpoint_route", cause: later }), undefined);
  assert.equal(knownRuntimeFailureCode(`runtime_endpoint_route_${later}`), false);
  // The new reason itself is in this code's vocabulary.
  assert.equal(knownRuntimeFailureCode("runtime_endpoint_route_slot_controller_code"), true);
});
