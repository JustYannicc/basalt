import type { ControlErrorCode } from "../contract.ts";
import type { Result } from "../index.ts";

/**
 * Whether an error the pool sent back ANSWERS a read (what was drawn no longer applies, so it goes)
 * or only FAILED it (what was drawn stays, marked as not confirmed). Closed, so a new code does not
 * compile until someone decides it.
 */
const kinds = {
  unauthorized: "answer",
  not_owner: "answer",
  invalid_session: "answer",
  not_found: "answer",
  ProviderAppConnectionRequired: "answer",
  unknown_provider: "answer",
  route_unsupported: "answer",
  invalid_query: "answer",
  // It answers this range: drawing another range's figures under it would mislabel them.
  history_too_large: "answer",
  backend_unavailable: "failure",
  history_timeout: "failure",
  busy: "failure",
  // Not answered to the App tab's reads; were one to arrive, it refuses the read.
  invalid_callback: "answer",
  invalid_login_file: "answer",
  bulk_import_not_provisioned: "answer",
} as const satisfies Record<ControlErrorCode, "answer" | "failure">;

const known = (code: string): code is ControlErrorCode => Object.hasOwn(kinds, code);

/**
 * The pool's answer to a read: figures, or an error that says the figures no longer apply. A code
 * this bundle does not know answers too: it may be a refusal released after this tab loaded, and
 * figures kept after access ended are the worse error.
 */
export const isAnswer = (result: Result<unknown>) =>
  result.ok || !known(result.error) || kinds[result.error] === "answer";

/**
 * What a unit draws after a read of it came back: an answer replaces what was drawn; an error that
 * only fails the read keeps it and is said in its own words, or is drawn itself when nothing was.
 */
export function afterRead<T>(
  drawn: Result<T> | undefined,
  result: Result<T>,
): { readonly drawn: Result<T>; readonly failure?: string } {
  const failure = failureOf(result);
  if (failure === undefined) return { drawn: result };
  return { drawn: drawn ?? result, failure };
}

/** The message of an error that only fails a read, or undefined for an answer. */
export const failureOf = (result: Result<unknown>) =>
  result.ok || isAnswer(result) ? undefined : result.message;

/**
 * A usage route's refusal, from its status: the host answers these with its own errors, not the
 * pool's codes. The network, a body that does not decode and a 5xx fail the read; a status this
 * bundle does not know refuses it.
 */
export function usageRefusal(
  status: number,
  messages: { readonly forbidden: string; readonly failed: string },
): Extract<Result<never>, { ok: false }> {
  if (status === 403) return { ok: false, error: "unauthorized", message: messages.forbidden };
  if (status === 409)
    return {
      ok: false,
      error: "backend_unavailable",
      message: "This pool app was just updated. Reload to read its usage.",
    };
  if (status === 429) return { ok: false, error: "busy", message: messages.failed };
  if (status === 504) return { ok: false, error: "history_timeout", message: messages.failed };
  if (status >= 500) return { ok: false, error: "backend_unavailable", message: messages.failed };
  const refused = "This usage isn't available here. Reload the page to read it again.";
  if (status === 404) return { ok: false, error: "not_found", message: refused };
  return { ok: false, error: "invalid_query", message: refused };
}
