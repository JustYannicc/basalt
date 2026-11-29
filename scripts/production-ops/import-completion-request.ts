import { readFileSync } from "node:fs";
import {
  importCompletionRequest,
  importCompletionScope,
  importCompletionSelection,
} from "../../src/pool/model-history/import-completion-contract.ts";

/**
 * Turns a completion selection, made on the operator's machine by the manifest proof over the
 * frozen export, into the lane's request: the same terms, the pool and source as their stored
 * scope. Prints only that request, which holds counts, digests and timestamps.
 */
const path = process.argv[2];
if (!path) throw new Error("Usage: import-completion-request.ts <selection.json>");
const { pool, source, ...terms } = importCompletionSelection(
  JSON.parse(readFileSync(path, "utf8")),
);
const scope = await importCompletionScope({ pool, source });
process.stdout.write(
  `${JSON.stringify(importCompletionRequest({ poolScope: scope.pool, sourceScope: scope.source, ...terms }))}\n`,
);
