import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { signEnvelope } from "../../src/pool/token.ts";
import {
  completionDifferences,
  completionHash,
  completionStop,
  type CompletionStop,
  importCompletionRequest,
  type CompletionDifference,
} from "../../src/pool/model-history/import-completion-contract.ts";
import {
  importCompletionOpsName,
  importCompletionOpsPath,
} from "../../src/pool/model-history/import-completion-ops-paths.ts";
import { reconcileRanges } from "../../src/pool/model-history/import-reconcile.ts";
import { canonical, hash } from "./encoding.ts";
import { failure, OperationFailure, type CompletionReason } from "./failure.ts";
import type { OpsInput } from "./client.ts";

// The operator script's bounds: each dry-run call stores a slice of ranges, so it repeats; a
// session that hit its deadline lost at most that slice, so a few 503s are retried too.
const reconcileCalls = 600;
const deadlines = 3;
// Well inside the workflow's 30 minutes, so a run that has to stop still says how far it got.
const reconcileWindowMs = 22 * 60_000;

/**
 * The dry run's pause between calls, which the dispatch's `pace_seconds` sets. Each call reads one
 * range of the whole history table, so the pause is what keeps the reads near the database's
 * baseline. It changes when ranges are read, never what is read or stored.
 */
export const defaultPaceSeconds = 6;
const paceBounds = { min: 2, max: 60 } as const;
/** The dispatch's value as whole seconds within the bounds; none means the default. */
export function paceSeconds(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return defaultPaceSeconds;
  if (!/^[0-9]{1,2}$/u.test(raw)) return undefined;
  const seconds = Number(raw);
  return seconds >= paceBounds.min && seconds <= paceBounds.max ? seconds : undefined;
}

/**
 * Tests replace the waits and the printed line; the pause comes from the dispatch. After a session
 * deadline the lane waits longer, since the cancelled statement may still be finishing.
 */
export interface CompletionPacing {
  readonly pauseMs?: number;
  readonly retryMs?: number;
  readonly sleep?: (ms: number) => Promise<unknown>;
  readonly log?: (line: string) => void;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const hex64 = (value: unknown) => (completionHash(value) ? value : undefined);
const count = (value: unknown) =>
  typeof value === "string" && /^[0-9]{1,20}$/u.test(value) ? value : undefined;
// The contract's own timestamp shape for a difference's value.
const time = (value: unknown) =>
  typeof value === "string" && /^[0-9TZ:.+-]{20,30}$/u.test(value) ? value : undefined;
const flag = (value: unknown) => (typeof value === "boolean" ? value : undefined);
const ranges = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= reconcileRanges
    ? value
    : undefined;
const defined = (fields: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));

const refused = (
  reason: CompletionReason,
  extra: {
    httpStatus?: number;
    differences?: CompletionDifference[];
    ranges?: number;
    stop?: CompletionStop;
  } = {},
): OperationFailure => {
  const { httpStatus, stop, ...completion } = extra;
  return new OperationFailure({
    ...failure(
      reason === "unavailable" || reason === "unreachable" ? "unknown" : "refused",
      reason === "request_invalid" || reason === "pace_invalid" || reason === "previous_mismatch"
        ? "config"
        : "request",
      httpStatus,
    ),
    completion: { reason, ...completion, ...stop },
  });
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
    return { differences: completionDifferences(value) };
  } catch {
    return {};
  }
};

async function boundedText(response: Response, limit: number): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Import completion as a production-ops operation: `inventory` verifies (reads the certificate),
 * `migrate` dry-run reconciles and plans, `migrate` apply records the planned certificate. Nothing
 * it answers is a secret or an id, so nothing is encrypted and the recipient is not used.
 */
export async function importCompletionOperation(
  input: OpsInput,
  fetcher: typeof fetch = fetch,
  pacing: CompletionPacing = {},
): Promise<Record<string, unknown>> {
  const pace = paceSeconds(input.paceSeconds);
  if (pace === undefined) throw refused("pace_invalid");
  const pauseMs = pacing.pauseMs ?? pace * 1000,
    retryMs = pacing.retryMs ?? 5_000,
    wait = pacing.sleep ?? sleep,
    log = pacing.log ?? ((line: string) => void process.stdout.write(`${line}\n`));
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
      !completionHash(input.planSha256) ||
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
      throw new OperationFailure(failure("auth", "auth"));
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
    const text = await boundedText(response, response.ok ? 65_536 : 8_192).catch(() => undefined);
    if (text === undefined) throw refused("unavailable", { httpStatus: response.status });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status: response.status, body: record(body) ? body : {} };
  };

  const started = Date.now();
  if (action === "dry-run") log(`Import completion dry run paced at ${pace} s between calls.`);
  let reply = await call();
  let calls = 1;
  // A source that grows while it reconciles starts over; the second time it is refused, not chased.
  let storedRanges = 0;
  let restarts = 0;
  for (let failed = 0; action === "dry-run" && (reply.status === 202 || reply.status === 503);) {
    if (reply.status === 503) {
      if (++failed > deadlines) break;
    } else {
      const now = ranges(reply.body.ranges) ?? 0;
      if (now < storedRanges && ++restarts > 1)
        throw refused("source_changed", { httpStatus: 202 });
      storedRanges = now;
    }
    if (calls >= reconcileCalls || Date.now() - started >= reconcileWindowMs) break;
    // After a session deadline the wait is never shorter than the pace the dispatch asked for.
    await wait(reply.status === 503 ? Math.max(pauseMs, retryMs * 2 ** (failed - 1)) : pauseMs);
    reply = await call();
    calls++;
  }
  const { body } = reply;
  if (reply.status === 202)
    throw refused("reconciling", { httpStatus: 202, ranges: ranges(body.ranges) ?? 0 });
  const stop = completionStop(body);
  if (reply.status === 409 && (body.error === "unguarded" || body.error === "table_too_large"))
    throw refused(body.error, { httpStatus: 409, stop });
  if (reply.status === 409)
    throw refused("differences", { httpStatus: 409, ...differencesOf(body.differences) });
  if (reply.status === 400 || reply.status === 401 || reply.status === 413) {
    const said = body.error;
    throw refused(
      said === "unauthenticated" || said === "go_mismatch" || said === "live_source"
        ? said
        : "request_invalid",
      { httpStatus: reply.status, stop },
    );
  }
  if (reply.status !== 200 || body.action !== action)
    throw refused("unavailable", { httpStatus: reply.status, stop });

  const kept = { action, selection: importCompletionOpsName, requestSha256, calls };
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
    )
      throw refused("differences", { httpStatus: 200, ...differencesOf(body.differences) });
    return plan;
  }
  const standing = certificate(body.certificate);
  if (!record(standing) || body.matches !== true) throw refused("readback", { httpStatus: 200 });
  return defined({
    ...kept,
    planSha256: hex64(body.planSha256),
    writes: body.writes === 0 || body.writes === 1 ? body.writes : undefined,
    repeated: flag(body.repeated),
    certificate: standing,
    matches: true,
  });
}
