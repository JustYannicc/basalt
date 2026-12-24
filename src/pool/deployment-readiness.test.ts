import assert from "node:assert/strict";
import { test } from "node:test";
import {
  handleDeploymentReadiness,
  deploymentReadinessPrefix,
  decodeRuntimeReady,
} from "./deployment-readiness.ts";
import { signEnvelope } from "./token.ts";
const target = { candidate: "a".repeat(40), workerInput: "b".repeat(64), imageHash: "1234abcd" };
const key = "c".repeat(64),
  now = 100_000;
// The upload the entrypoint answering runs; a ready controller runs the same one.
const entryVersion = "11111111-1111-4111-8111-111111111111";
const receipt = {
  ...target,
  desiredRevisionMatch: true as const,
  instanceId: "d".repeat(64),
  version: entryVersion,
  bootId: "boot",
  readyAt: now,
};
const request = (envelope: string) =>
  new Request("http://private/deployment-readiness", {
    method: "POST",
    body: JSON.stringify({ envelope }),
  });

test("only the release's own signed target can warm or adopt", async () => {
  let calls = 0;
  const invoke = (input: Request) =>
    handleDeploymentReadiness(
      input,
      target,
      key,
      async () => {
        calls++;
        return receipt;
      },
      () => now,
      entryVersion,
    );
  for (const input of [
    new Request("http://private/deployment-readiness"),
    request("invalid"),
    request(
      await signEnvelope("e".repeat(64), deploymentReadinessPrefix, {
        ...target,
        version: entryVersion,
        at: now,
        expiresAt: now + 60_000,
      }),
    ),
    request(
      await signEnvelope(key, "ordinary-pool-token", {
        ...target,
        version: entryVersion,
        at: now,
        expiresAt: now + 60_000,
      }),
    ),
    request(
      await signEnvelope(key, deploymentReadinessPrefix, {
        ...target,
        version: entryVersion,
        candidate: "old",
        at: now,
        expiresAt: now + 60_000,
      }),
    ),
    request(
      await signEnvelope(key, deploymentReadinessPrefix, {
        ...target,
        version: entryVersion,
        at: now - 60_000,
        expiresAt: now,
      }),
    ),
  ])
    assert.notEqual((await invoke(input)).status, 200);
  assert.equal(calls, 0);
  const valid = await signEnvelope(key, deploymentReadinessPrefix, {
    ...target,
    version: entryVersion,
    at: now,
    expiresAt: now + 60_000,
  });
  assert.deepEqual(await (await invoke(request(valid))).json(), { ...receipt, entryVersion });
  assert.equal(calls, 1);
});

test("a controller on another upload is not ready although its code matches, so it is asked to adopt", async () => {
  const signed = await signEnvelope(key, deploymentReadinessPrefix, {
    ...target,
    version: entryVersion,
    at: now,
    expiresAt: now + 60_000,
  });
  // Two absent versions are never one upload: a controller that names none isn't ready either.
  for (const observed of [
    { ...receipt, version: "22222222-2222-4222-8222-222222222222" },
    { ...receipt, version: undefined },
  ]) {
    const response = await handleDeploymentReadiness(
      request(signed),
      target,
      key,
      async () => observed,
      () => now,
      entryVersion,
    );
    assert.equal(response.status, 503);
    const body = (await response.json()) as { outcome: string; stage: string };
    assert.equal(body.outcome, "adopting");
    assert.equal(body.stage, "version");
  }
});

test("while both versions answer, only an entrypoint on the release's own upload reaches the controller", async () => {
  // The release signs the version it deployed; the previous version still answers some requests.
  const release = await signEnvelope(key, deploymentReadinessPrefix, {
    ...target,
    version: entryVersion,
    phase: "adoption",
    at: now,
    expiresAt: now + 60_000,
  });
  const unsigned = await signEnvelope(key, deploymentReadinessPrefix, {
    ...target,
    phase: "adoption",
    at: now,
    expiresAt: now + 60_000,
  });
  let reached = 0;
  const answer = (envelope: string, entry: string | undefined) =>
    handleDeploymentReadiness(
      request(envelope),
      target,
      key,
      async () => {
        reached++;
        return receipt;
      },
      () => now,
      entry,
    );
  // The previous upload's entrypoint, one that names no version, and an envelope with no version:
  // each is refused before the controller is read, so none can start or steer a handover.
  for (const [envelope, entry] of [
    [release, "22222222-2222-4222-8222-222222222222"],
    [unsigned, entryVersion],
  ] as const)
    assert.equal((await answer(envelope, entry)).status, 409);
  // This code deployed without its version binding: refused at once, never waited out.
  const unbound = await answer(release, undefined);
  assert.equal(unbound.status, 412);
  assert.deepEqual(await unbound.json(), { outcome: "version-unavailable", stage: "readiness" });
  assert.equal(reached, 0);
  assert.equal((await answer(release, entryVersion)).status, 200);
  assert.equal(reached, 1);
});

test("an old or malformed runtime never qualifies as target readiness", () => {
  assert.throws(() => decodeRuntimeReady({ ...receipt, desiredRevisionMatch: false }, target));
  assert.throws(() => decodeRuntimeReady({ ...receipt, workerInput: "old" }, target));
  assert.throws(() => decodeRuntimeReady({ ...receipt, bootId: "secret@host.invalid" }, target));
  assert.deepEqual(
    decodeRuntimeReady({ ...receipt, privateField: "never-output" }, target),
    receipt,
  );
});

for (const field of ["candidate", "workerInput", "imageHash"] as const)
  test(`a previous Durable Object ${field} reports pending adoption`, async () => {
    const signed = await signEnvelope(key, deploymentReadinessPrefix, {
      ...target,
      version: entryVersion,
      at: now,
      expiresAt: now + 60_000,
    });
    const response = await handleDeploymentReadiness(
      request(signed),
      target,
      key,
      async () => ({ ...receipt, [field]: "previous-runtime" }),
      () => now,
      entryVersion,
    );
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { outcome: "readiness-error", stage: "readiness" });
  });

test("signed code adoption reports only release identity without warming the runtime", async () => {
  const signed = await signEnvelope(key, deploymentReadinessPrefix, {
    ...target,
    version: entryVersion,
    phase: "adoption",
    at: now,
    expiresAt: now + 60_000,
  });
  const observed = { ...receipt, candidate: "e".repeat(40), privateField: "never-output" };
  const response = await handleDeploymentReadiness(
    request(signed),
    target,
    key,
    async (phase) => {
      assert.equal(phase, "adoption");
      return observed;
    },
    () => now,
    entryVersion,
  );
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    outcome: "adopting",
    observed: {
      candidate: observed.candidate,
      workerInput: target.workerInput,
      imageHash: target.imageHash,
      instanceId: receipt.instanceId,
      version: entryVersion,
      entryVersion,
    },
  });
  // The same code on another upload is still adopting.
  const otherUpload = await handleDeploymentReadiness(
    request(signed),
    target,
    key,
    async () => ({ ...receipt, version: "22222222-2222-4222-8222-222222222222" }),
    () => now,
    entryVersion,
  );
  assert.equal(otherUpload.status, 503);
  const adopted = await handleDeploymentReadiness(
    request(signed),
    target,
    key,
    async () => receipt,
    () => now,
    entryVersion,
  );
  assert.equal(adopted.status, 200);
  assert.deepEqual(await adopted.json(), {
    ...target,
    instanceId: receipt.instanceId,
    version: entryVersion,
    entryVersion,
  });
});

test("code adoption never returns malformed or private identity values", async () => {
  const signed = await signEnvelope(key, deploymentReadinessPrefix, {
    ...target,
    version: entryVersion,
    phase: "adoption",
    at: now,
    expiresAt: now + 60_000,
  });
  const response = await handleDeploymentReadiness(
    request(signed),
    target,
    key,
    async () => ({ ...receipt, candidate: "private@host.invalid" }),
    () => now,
    entryVersion,
  );
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { outcome: "readiness-error", stage: "readiness" });
});
