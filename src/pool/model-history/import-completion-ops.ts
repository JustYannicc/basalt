import { Schema } from "effect";
import { openEnvelope } from "../token.ts";
import { withHistoryDatabase } from "./database.ts";
import {
  importCompletionRequest,
  type CompletionScope,
  type CompletionTerms,
} from "./import-completion-contract.ts";
import { reconcileBudgetMs, runImportCompletion, savedCompletion } from "./import-completion.ts";
import { importCompletionOpsName } from "./import-completion-ops-paths.ts";
import { inLimitedTransaction } from "./import-reconcile.ts";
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

class Refused extends Error {
  readonly status: number;
  readonly error: string;
  constructor(status: number, error: string) {
    super(error);
    this.status = status;
    this.error = error;
  }
}

const answer = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

const certificateKeys = [
  "frozenFrom",
  "frozenTo",
  "upperSourceId",
  "manifestDigest",
  "accountMappingDigest",
  "idsDigest",
  "verifiedRows",
] as const;

/** The stored certificate, read in its own read-only snapshot, and whether it is exactly this one. */
async function certificate(db: HistoryDatabase, scope: CompletionScope, terms: CompletionTerms) {
  const row = await inLimitedTransaction(db, "BEGIN TRANSACTION READ ONLY", () =>
    savedCompletion(db, scope),
  );
  if (row === null) return { certificate: null, matches: false };
  const stored = Object.fromEntries(certificateKeys.map((key) => [key, String(row[key])]));
  return {
    certificate: stored,
    matches: certificateKeys.every((key) => stored[key] === terms[key]),
  };
}

async function boundedText(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw new Refused(400, "request_invalid");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 32_768) {
        await reader.cancel();
        throw new Refused(413, "request_invalid");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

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
  options: { budgetMs?: number } = {},
): Promise<Response> {
  const started = Date.now();
  try {
    if (request.method !== "POST") throw new Refused(405, "method");
    let body: unknown;
    try {
      body = JSON.parse(await boundedText(request));
    } catch (error) {
      if (error instanceof Refused) throw error;
      throw new Refused(400, "request_invalid");
    }
    const envelope =
      typeof body === "object" && body !== null && "envelope" in body ? body.envelope : undefined;
    if (typeof envelope !== "string") throw new Refused(400, "request_invalid");
    const decoded = await openEnvelope(secret, "sbops1", envelope).catch(() => undefined);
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
    if (
      action === "apply" &&
      (planSha256 === undefined || !/^[a-f0-9]{64}$/.test(planSha256) || go !== `GO ${planSha256}`)
    )
      throw new Refused(400, "go_mismatch");
    return await withHistoryDatabase(connectionString, async (db) => {
      if (action === "verify") return answer({ action, ...(await certificate(db, scope, terms)) });
      const response = await runImportCompletion(
        db,
        { selection: terms, scope, apply: action === "apply", digest: planSha256 },
        started,
        options.budgetMs ?? reconcileBudgetMs,
      );
      const result = (await response.json()) as Record<string, unknown>;
      if (action === "dry-run")
        return response.status === 202
          ? answer({ action, ...result }, 202)
          : answer({
              action,
              status: "planned",
              progressWrites: true,
              planSha256: result.digest,
              reconciled: result.reconciled,
              contiguous: result.contiguous,
              alreadyComplete: result.alreadyComplete,
              differences: result.differences,
              current: result.current,
              actual: result.actual,
            });
      if (response.status === 200) {
        const read = await certificate(db, scope, terms);
        return answer({
          action,
          status: "complete",
          planSha256,
          writes: result.alreadyComplete === true ? 0 : 1,
          repeated: result.alreadyComplete === true,
          ...read,
        });
      }
      // The first apply changed the plan it was approved with, so its repeat cannot match it;
      // the certificate already standing for exactly this request is a repeat, and writes nothing.
      const read = await certificate(db, scope, terms);
      if (read.matches)
        return answer({
          action,
          status: "complete",
          planSha256,
          writes: 0,
          repeated: true,
          ...read,
        });
      return answer(result, response.status);
    });
  } catch (error) {
    if (error instanceof Refused) return answer({ error: error.error }, error.status);
    if (error instanceof HistoryInputError) return answer({ error: "request_invalid" }, 400);
    return answer({ error: "unavailable" }, 503);
  }
}
