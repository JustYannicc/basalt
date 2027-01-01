import { Schema } from "effect";
import { openEnvelope } from "./token.ts";

export const deploymentReadinessPath = "/deployment-readiness";
export const deploymentReadinessPrefix = "sbpdr1";
const targetFields = {
  candidate: Schema.String,
  workerInput: Schema.String,
  imageHash: Schema.String,
};
export const RuntimeIdentity = Schema.Struct({
  ...targetFields,
  instanceId: Schema.String,
  /** The platform's version id of the upload the controller runs; absent when it names none. */
  version: Schema.optional(Schema.String),
  /** The version id of the entrypoint that answered, which readiness compares it with. */
  entryVersion: Schema.optional(Schema.String),
});
export type RuntimeIdentity = typeof RuntimeIdentity.Type;
export type RuntimeTarget = Pick<RuntimeIdentity, "candidate" | "workerInput" | "imageHash">;
export type ReadinessPhase = "adoption" | "runtime";
export const RuntimeReady = Schema.Struct({
  ...RuntimeIdentity.fields,
  desiredRevisionMatch: Schema.Literal(true),
  bootId: Schema.String,
  readyAt: Schema.Number,
});
export type RuntimeReady = typeof RuntimeReady.Type;
const RequestTarget = Schema.Struct({
  ...targetFields,
  /** The version the release deployed, read after its apply. */
  version: Schema.optional(Schema.String),
  phase: Schema.optional(Schema.Literals(["adoption", "runtime"])),
  at: Schema.Number,
  expiresAt: Schema.Number,
});

/** Only the private service entrypoint calls this, with a short-lived deployment signature. */
export async function handleDeploymentReadiness(
  request: Request,
  target: RuntimeTarget,
  secret: string,
  ready: (phase: ReadinessPhase) => Promise<unknown>,
  now = Date.now,
  /** This entrypoint's own version id: the upload the controller must run to be ready. */
  entryVersion?: string,
) {
  try {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const text = await request.text();
    if (text.length > 8192) return new Response(null, { status: 413 });
    const body = Schema.decodeUnknownSync(Schema.Struct({ envelope: Schema.String }))(
      JSON.parse(text),
    );
    const value = Schema.decodeUnknownSync(RequestTarget)(
      await openEnvelope(secret, deploymentReadinessPrefix, body.envelope),
    );
    if (
      !Number.isSafeInteger(value.at) ||
      !Number.isSafeInteger(value.expiresAt) ||
      value.at > now() + 5000 ||
      value.expiresAt <= now() ||
      value.expiresAt <= value.at ||
      value.expiresAt > value.at + 60_000
    )
      return new Response(null, { status: 401 });
    // An entrypoint on other code, or on any upload but the release's own, is the previous version
    // still answering: refused, as its next request reaches the release. Only then can a read start
    // a handover, so two versions answering at once never drain the controller back and forth.
    if (
      value.candidate !== target.candidate ||
      value.workerInput !== target.workerInput ||
      value.imageHash !== target.imageHash
    )
      return new Response(null, { status: 409 });
    // This code without its version binding can never be judged ready: said at once, not waited out.
    if (entryVersion === undefined)
      return Response.json(
        { outcome: "version-unavailable", stage: "readiness" },
        { status: 412, headers: { "Cache-Control": "no-store" } },
      );
    if (!sameVersion(value.version, entryVersion)) return new Response(null, { status: 409 });
    const phase = value.phase ?? "runtime";
    const observed = await ready(phase);
    const entry = entryVersion === undefined ? {} : { entryVersion };
    if (phase === "adoption") {
      const identity = { ...decodeRuntimeIdentity(observed), ...entry };
      if (!sameRuntimeTarget(identity, target) || !sameVersion(identity.version, entryVersion))
        return Response.json(
          { outcome: "adopting", observed: identity },
          { status: 503, headers: { "Cache-Control": "no-store" } },
        );
      return Response.json(identity, { headers: { "Cache-Control": "no-store" } });
    }
    const receipt = { ...decodeRuntimeReady(observed, target), ...entry };
    // A controller on another upload isn't ready although its code matches: refused, so the
    // release's adoption read follows and the controller hands over.
    if (!sameVersion(receipt.version, entryVersion))
      return Response.json(
        { outcome: "adopting", stage: "version", observed: receipt },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    return Response.json(receipt, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ outcome: "readiness-error", stage: "readiness" }, { status: 503 });
  }
}

export function decodeRuntimeIdentity(value: unknown): RuntimeIdentity {
  const identity = Schema.decodeUnknownSync(RuntimeIdentity)(value);
  if (
    !/^[a-f0-9]{40}$/.test(identity.candidate) ||
    !/^[a-f0-9]{64}$/.test(identity.workerInput) ||
    !/^[a-f0-9]{1,64}$/.test(identity.imageHash) ||
    !/^[a-f0-9]{64}$/.test(identity.instanceId)
  )
    throw new Error("Invalid runtime code identity");
  return identity;
}

/** Two absent versions are never the same version: an unknown one counts as different. */
export const sameVersion = (left: string | undefined, right: string | undefined) =>
  left !== undefined && right !== undefined && left === right;

export const sameRuntimeTarget = (identity: RuntimeTarget, target: RuntimeTarget) =>
  identity.candidate === target.candidate &&
  identity.workerInput === target.workerInput &&
  identity.imageHash === target.imageHash;

export function decodeRuntimeReady(
  value: unknown,
  target: Pick<RuntimeReady, "candidate" | "workerInput" | "imageHash">,
): RuntimeReady {
  const receipt = Schema.decodeUnknownSync(RuntimeReady)(value);
  if (
    !sameRuntimeTarget(receipt, target) ||
    !/^[a-f0-9]{64}$/.test(receipt.instanceId) ||
    !/^[a-zA-Z0-9-]{1,128}$/.test(receipt.bootId) ||
    !Number.isSafeInteger(receipt.readyAt) ||
    receipt.readyAt < 0
  )
    throw new Error("Invalid runtime readiness receipt");
  return receipt;
}
