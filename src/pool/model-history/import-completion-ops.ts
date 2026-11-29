import { Schema } from "effect";
import { digest } from "../backend-users.ts";
import { boundedLog } from "../bounded-log.ts";
import { json, object, readBody } from "../json.ts";
import { openEnvelope } from "../token.ts";
import { withHistoryDatabase } from "./database.ts";
import { homeHistorySource } from "./home.ts";
import {
  completionHash,
  importCompletionRequest,
  type CompletionScope,
  type CompletionTerms,
} from "./import-completion-contract.ts";
import {
  certificateKeys,
  runImportCompletion,
  sameCertificate,
  savedCompletion,
} from "./import-completion.ts";
import { importCompletionOpsName } from "./import-completion-ops-paths.ts";
import { inLimitedTransaction, ReconcileTooLarge, ReconcileUnguarded } from "./import-reconcile.ts";
import { historyTimeoutReason, HistoryTimeoutFailure } from "./series-deadline.ts";
import { HistoryInputError } from "./record.ts";
import type { HistoryDatabase } from "./schema.ts";

const Signed = Schema.Struct({
  version: Schema.Literal(1),
  id: Schema.String,
  target: Schema.String,
  at: Schema.Number,
  expiresAt: Schema.Number,
  operation: Schema.Struct({
    action: Schema.Literals(["verify", "dry-run", "apply"]),
    selection: Schema.Literal(importCompletionOpsName),
    request: Schema.Unknown,
    planSha256: Schema.optional(Schema.String),
    go: Schema.optional(Schema.String),
  }),
});

type Reason =
  | "method"
  | "request_invalid"
  | "unauthenticated"
  | "go_mismatch"
  | "live_source"
  | "unguarded"
  | "table_too_large";
class Refused extends Error {
  readonly status: number;
  readonly reason: Reason;
  constructor(status: number, reason: Reason) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

/** Live capture's sources are never an import, so nothing may certify them complete. */
const liveSources = Promise.all([digest(homeHistorySource), digest("pool-gateway-v1")]);

/** The stored certificate, read in its own read-only snapshot, and whether it is exactly this one. */
async function certificate(db: HistoryDatabase, scope: CompletionScope, terms: CompletionTerms) {
  const row = await inLimitedTransaction(db, "BEGIN TRANSACTION READ ONLY", () =>
    savedCompletion(db, scope),
  );
  return {
    certificate:
      row === null ? null : Object.fromEntries(certificateKeys.map((key) => [key, row[key]])),
    matches: sameCertificate(row, terms),
  };
}

export type CompletionPhase = "request" | "reconcile" | "plan" | "apply" | "readback" | "verify";

/**
 * What ended a call that the handler cannot answer: a closed cause, the timeout's own word or the
 * SQL state's class, never a driver's text. The deadline wraps its timeout, so the chain is read.
 */
function causeOf(error: unknown) {
  for (let item = error, depth = 0; item !== undefined && depth < 4; depth++) {
    const timeout = historyTimeoutReason(item);
    if (timeout) return { cause: "timeout" as const, timeout };
    // A Postgres error carries its severity beside its SQL state; a socket error's code is no class.
    const code =
      typeof item === "object" && item !== null && "severity" in item && "code" in item
        ? item.code
        : undefined;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code))
      return { cause: "database" as const, sqlStateClass: code.slice(0, 2) };
    if (item instanceof SyntaxError) return { cause: "decode" as const };
    item =
      item instanceof Error && !(item instanceof HistoryTimeoutFailure) ? item.cause : undefined;
  }
  return { cause: "other" as const };
}

/** Only a stale plan digest, with the certificate already standing: the repeat of an applied plan. */
const onlyPlanDigest = (refusal: Record<string, unknown>) =>
  Array.isArray(refusal.differences) &&
  refusal.differences.length === 1 &&
  object(refusal.differences[0]) &&
  refusal.differences[0].field === "planDigest";

/**
 * The production-ops lane's entry to import completion. Only the release signer's envelope has
 * authority, and the request names the pool and source by their stored scope, so nothing here
 * learns or answers an id: only counts, digests and the frozen range. A dry run writes
 * reconciliation progress rows; an apply writes the one certificate row; a verify only reads.
 */
export async function handleImportCompletionOps(
  request: Request,
  connectionString: string | undefined,
  secret: string,
  target: string,
  options: {
    budgetMs?: number;
    /** A test's own session, so it can read what one call cost the database. */
    session?: <T>(work: (db: HistoryDatabase) => Promise<T>) => Promise<T>;
  } = {},
): Promise<Response> {
  const started = Date.now();
  let phase: CompletionPhase = "request";
  try {
    if (request.method !== "POST") throw new Refused(405, "method");
    const bytes = await readBody(request, 32_768);
    if (bytes === undefined) throw new Refused(413, "request_invalid");
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new Refused(400, "request_invalid");
    }
    if (!object(body) || typeof body.envelope !== "string")
      throw new Refused(400, "request_invalid");
    const decoded = await openEnvelope(secret, "sbops1", body.envelope).catch(() => undefined);
    if (decoded === null || decoded === undefined) throw new Refused(401, "unauthenticated");
    const signed = Schema.decodeUnknownOption(Signed)(decoded);
    const now = Date.now();
    if (
      signed._tag === "None" ||
      signed.value.target !== target ||
      signed.value.id.length > 128 ||
      signed.value.at > now + 5_000 ||
      signed.value.expiresAt <= now ||
      signed.value.expiresAt > signed.value.at + 60_000
    )
      throw new Refused(401, "unauthenticated");
    const { action, planSha256, go } = signed.value.operation;
    const terms = importCompletionRequest(signed.value.operation.request);
    const scope = { pool: terms.poolScope, source: terms.sourceScope };
    if ((await liveSources).includes(scope.source)) throw new Refused(400, "live_source");
    if (action === "apply" && (!completionHash(planSha256) || go !== `GO ${planSha256}`))
      throw new Refused(400, "go_mismatch");
    const session =
      options.session ??
      (<T>(work: (db: HistoryDatabase) => Promise<T>) =>
        withHistoryDatabase(connectionString, work));
    return await session(async (db) => {
      if (action === "verify") {
        phase = "verify";
        return json({ action, ...(await certificate(db, scope, terms)) });
      }
      const response = await runImportCompletion(db, {
        selection: terms,
        scope,
        apply: action === "apply",
        digest: planSha256,
        started,
        budgetMs: options.budgetMs,
        onPhase: (next) => (phase = next),
      });
      const result = (await response.json()) as Record<string, unknown>;
      if (action === "dry-run")
        return response.status === 202
          ? json({ action, ...result }, 202)
          : json({
              action,
              planSha256: result.digest,
              reconciled: result.reconciled,
              contiguous: result.contiguous,
              alreadyComplete: result.alreadyComplete,
              differences: result.differences,
              current: result.current,
              actual: result.actual,
            });
      if (response.status !== 200 && !(response.status === 409 && onlyPlanDigest(result)))
        return json(result, response.status);
      // An applied plan changes the plan it was approved with, so its repeat differs only there.
      phase = "readback";
      const read = await certificate(db, scope, terms);
      if (response.status !== 200 && !read.matches) return json(result, response.status);
      const wrote = response.status === 200 && result.alreadyComplete !== true;
      return json({ action, planSha256, writes: wrote ? 1 : 0, repeated: !wrote, ...read });
    });
  } catch (error) {
    const refusal =
      error instanceof Refused
        ? error
        : error instanceof HistoryInputError
          ? new Refused(400, "request_invalid")
          : error instanceof ReconcileUnguarded
            ? new Refused(409, "unguarded")
            : error instanceof ReconcileTooLarge
              ? new Refused(409, "table_too_large")
              : undefined;
    const elapsedMs = Date.now() - started;
    // Fixed words and numbers only: never the request, the envelope or a driver's error.
    const detail = refusal
      ? { reason: refusal.reason, phase, elapsedMs }
      : { reason: "unavailable", ...causeOf(error), phase, elapsedMs };
    boundedLog("POOL_IMPORT_COMPLETION_REFUSED", detail);
    const { reason, ...said } = detail;
    return json({ error: reason, ...said }, refusal ? refusal.status : 503);
  }
}
