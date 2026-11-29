import { randomUUID } from "node:crypto";
import { signEnvelope } from "../../src/pool/token.ts";
import {
  completionDifferences,
  importCompletionRequest,
  type CompletionDifference,
} from "../../src/pool/model-history/import-completion-contract.ts";
import {
  importCompletionOpsName,
  importCompletionOpsPath,
} from "../../src/pool/model-history/import-completion-ops-paths.ts";
import { canonical, hash } from "./encoding.ts";
import { OperationFailure, type CompletionReason, type FailureReceipt } from "./failure.ts";
import type { OpsInput } from "./client.ts";

// The operator script's bounds: each dry-run call stores a slice of ranges, so it repeats; a
// session that hit its deadline lost at most that slice, so a few 503s are retried too.
const reconcileCalls = 600;
const deadlines = 3;
// Inside the workflow's 30 minutes, so a run that has to stop still says how far it got.
const reconcileWindowMs = 25 * 60_000;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const hex64 = (value: unknown) =>
  typeof value === "string" && /^[a-f0-9]{64}$/u.test(value) ? value : undefined;
const count = (value: unknown) =>
  typeof value === "string" && /^[0-9]{1,20}$/u.test(value) ? value : undefined;
const time = (value: unknown) =>
  typeof value === "string" && /^[0-9TZ:.+-]{20,35}$/u.test(value) ? value : undefined;
const flag = (value: unknown) => (typeof value === "boolean" ? value : undefined);
const small = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100_000
    ? value
    : undefined;
const defined = (fields: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));

const refused = (
  reason: CompletionReason,
  extra: { httpStatus?: number; differences?: CompletionDifference[]; ranges?: number } = {},
): OperationFailure => {
  const { httpStatus, ...completion } = extra;
  const receipt: FailureReceipt = {
    format: "basalt-production-ops-failure-v1",
    category: reason === "unavailable" || reason === "unreachable" ? "unknown" : "refused",
    phase: reason === "request_invalid" || reason === "previous_mismatch" ? "config" : "request",
    ...(httpStatus === undefined ? {} : { httpStatus }),
    completion: { reason, ...completion },
  };
  return new OperationFailure(receipt);
};

/** A certificate as the lane keeps it: its counts, digests and frozen range, nothing else. */
const certificate = (value: unknown) =>
  record(value)
    ? defined({
        frozenFrom: time(value.frozenFrom),
        frozenTo: time(value.frozenTo),
        upperSourceId: count(value.upperSourceId),
        verifiedRows: count(value.verifiedRows),
        manifestDigest: hex64(value.manifestDigest),
        accountMappingDigest: hex64(value.accountMappingDigest),
        idsDigest: hex64(value.idsDigest),
      })
    : value === null
      ? null
      : undefined;
const reconciled = (value: unknown) =>
  record(value)
    ? defined({
        rows: count(value.rows),
        frozenFrom: time(value.frozenFrom),
        frozenTo: time(value.frozenTo),
        idsDigest: hex64(value.idsDigest),
      })
    : undefined;

const differencesOf = (value: unknown) => {
  try {
    return completionDifferences(value);
  } catch {
    return undefined;
  }
};

/**
 * Import completion as a production-ops operation: `inventory` verifies (reads the certificate),
 * `migrate` dry-run reconciles and plans, `migrate` apply records the planned certificate. Nothing
 * it answers is a secret or an id, so nothing is encrypted and the recipient is not used.
 */
export async function importCompletionOperation(
  input: OpsInput,
  fetcher: typeof fetch = fetch,
): Promise<Record<string, unknown>> {
  const action =
    input.action === "inventory"
      ? "verify"
      : input.action === "migrate" && (input.mode === "dry-run" || input.mode === "apply")
        ? input.mode
        : undefined;
  if (action === undefined) throw refused("request_invalid");
  if (Buffer.byteLength(input.request) > 4096) throw refused("request_invalid");
  let request;
  try {
    request = importCompletionRequest(JSON.parse(input.request));
  } catch {
    throw refused("request_invalid");
  }
  const requestSha256 = hash(`${canonical(request)}\n`);
  if (action === "apply") {
    const previous = input.previous;
    if (
      !record(previous) ||
      previous.action !== "dry-run" ||
      previous.selection !== importCompletionOpsName ||
      previous.requestSha256 !== requestSha256 ||
      previous.reconciled !== true ||
      !/^[a-f0-9]{64}$/u.test(input.planSha256) ||
      previous.planSha256 !== input.planSha256 ||
      input.go !== `GO ${input.planSha256}`
    )
      throw refused("previous_mismatch");
  }
  const target = new URL(input.target);
  const call = async () => {
    const at = Date.now();
    const envelope = await signEnvelope(input.signingKey, "sbops1", {
      version: 1,
      id: randomUUID(),
      target: target.origin,
      at,
      expiresAt: at + 60_000,
      operation: {
        action,
        selection: importCompletionOpsName,
        request,
        ...(action === "apply" ? { planSha256: input.planSha256, go: input.go } : {}),
      },
    }).catch(() => {
      throw new OperationFailure({
        format: "basalt-production-ops-failure-v1",
        category: "auth",
        phase: "auth",
      });
    });
    const response = await fetcher(`${target.origin}${importCompletionOpsPath}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ envelope }),
      redirect: "error",
      // Longer than the pool's 20 s history session, so the pool ends a call first.
      signal: AbortSignal.timeout(60_000),
    }).catch(() => {
      throw refused("unreachable");
    });
    const text = await response.text().catch(() => "");
    if (text.length > (response.ok ? 65_536 : 8_192))
      throw refused("unavailable", { httpStatus: response.status });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status: response.status, body };
  };

  const started = Date.now();
  let reply = await call();
  let calls = 1;
  for (let failed = 0; action === "dry-run" && (reply.status === 202 || reply.status === 503);) {
    if (reply.status === 503 && ++failed > deadlines) break;
    if (calls >= reconcileCalls || Date.now() - started >= reconcileWindowMs) break;
    reply = await call();
    calls++;
  }
  const body = record(reply.body) ? reply.body : {};
  if (reply.status === 202)
    throw refused("reconciling", { httpStatus: 202, ranges: small(body.ranges) ?? 0 });
  if (reply.status === 409) {
    const differences = differencesOf(body.differences);
    throw refused("differences", {
      httpStatus: 409,
      ...(differences === undefined ? {} : { differences }),
    });
  }
  if (reply.status === 400 || reply.status === 401 || reply.status === 413) {
    const said = body.error;
    throw refused(
      said === "unauthenticated"
        ? "unauthenticated"
        : said === "go_mismatch"
          ? "go_mismatch"
          : "request_invalid",
      { httpStatus: reply.status },
    );
  }
  if (reply.status !== 200 || body.action !== action)
    throw refused("unavailable", { httpStatus: reply.status });

  const kept = defined({
    action,
    selection: importCompletionOpsName,
    requestSha256,
    calls,
  });
  if (action === "verify")
    return defined({
      ...kept,
      certificate: certificate(body.certificate),
      matches: flag(body.matches),
    });
  if (action === "dry-run") {
    const plan = defined({
      ...kept,
      progressWrites: true,
      planSha256: hex64(body.planSha256),
      reconciled: flag(body.reconciled),
      contiguous: flag(body.contiguous),
      alreadyComplete: flag(body.alreadyComplete),
      current: certificate(body.current),
      actual: reconciled(body.actual),
    });
    // A plan that would not apply is a refusal, so a successful dry run is always one apply can name.
    if (
      plan.planSha256 === undefined ||
      plan.reconciled !== true ||
      (plan.contiguous !== true && plan.alreadyComplete !== true)
    ) {
      const differences = differencesOf(body.differences);
      throw refused("differences", {
        httpStatus: 200,
        ...(differences === undefined ? {} : { differences }),
      });
    }
    return plan;
  }
  const stored = certificate(body.certificate);
  const matches = flag(body.matches);
  if (!record(stored) || matches !== true) throw refused("readback", { httpStatus: 200 });
  return defined({
    ...kept,
    planSha256: hex64(body.planSha256),
    writes: small(body.writes),
    repeated: flag(body.repeated),
    certificate: stored,
    matches,
  });
}
