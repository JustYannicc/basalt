import { mutation, object, query, string, type QueryContext } from "apps";
import { always, never } from "apps/operations/approval";
import type { Account } from "./contract.ts";
import type { ResetAttempt, ResetCredits, ResetResult } from "./action-contract.ts";
import { requirements } from "./requirements.ts";
type Context = QueryContext<typeof requirements>;
import { accountAsSeen } from "./account-as-seen.ts";
import { control, type Result } from "./control.ts";
import { withheldFromViewer } from "./withheld.ts";

const accountInput = object({ id: string({ minLength: 1 }) });
const path = (id: string, action: string) => `/accounts/${encodeURIComponent(id)}/${action}`;

/** A refresh answers with the account as this viewer is shown it, never the pool's own copy. */
export async function refreshAsSeen(ctx: Context, id: string) {
  const refreshed = await control<Account>(ctx, path(id, "refresh"), { method: "POST" });
  return refreshed.ok ? accountAsSeen(ctx, id, refreshed.value) : refreshed;
}
export const refreshUsage = mutation(
  {
    description:
      "Read this account's usage now, including idle accounts. Current pool members and the owner can force a collection at most once per 30 minutes per account. Answers with the account as the pool view shows it to you: its figures only if you may read it.",
    approval: never(),
    input: accountInput,
  },
  async (ctx: Context, { id }) => refreshAsSeen(ctx, id),
);
export const pauseAccount = mutation(
  {
    description:
      "Pause an account's routing without deleting its sign-in. Only the pool owner can do this.",
    approval: never(),
    input: accountInput,
  },
  async (ctx: Context, { id }) =>
    control<{ disabled: boolean }>(ctx, path(id, "pause"), { method: "POST" }),
);
export const resumeAccount = mutation(
  {
    description: "Resume a paused account. Only the pool owner can do this.",
    approval: never(),
    input: accountInput,
  },
  async (ctx: Context, { id }) =>
    control<{ disabled: boolean }>(ctx, path(id, "resume"), { method: "POST" }),
);
const callerRefusals = new Set(["unauthorized", "not_owner", "invalid_query"]);

/**
 * Clearing a cooldown stays the owner's to do. Whether there was one to clear is the account's to
 * show, so an owner who may not read it learns only that the clear was asked for, whatever the
 * pool's answer said.
 */
export async function clearCooldownAsSeen(ctx: Context, id: string) {
  const cleared = await control<{ cleared: boolean }>(ctx, path(id, "cooldown/clear"), {
    method: "POST",
  });
  // A refusal about the caller or the input says nothing about the account's condition.
  if (!cleared.ok && callerRefusals.has(cleared.error)) return cleared;
  const seen = await accountAsSeen(ctx, id);
  // Whether the account is in the pool comes from the pool view, which every member sees.
  if (!seen.ok && seen.error === "not_found") return seen;
  // Anything else, an answer or Home failing to give one, could vary with the cooldown.
  return seen.ok && !withheldFromViewer(seen.value)
    ? cleared
    : { ok: true as const, value: { requested: true as const } };
}
export const clearCooldown = mutation(
  {
    description:
      "Clear this account's routing cooldown after a quota refusal. Does not reset provider quota or resume a paused account. Only the pool owner can do this. For an account you may read it answers whether a cooldown was cleared; otherwise only that the clear was requested.",
    approval: never(),
    input: accountInput,
  },
  async (ctx: Context, { id }) => clearCooldownAsSeen(ctx, id),
);
/**
 * Reading an account's resets follows the account's own read rule, as the pool view does: pool
 * ownership alone doesn't make an account's figures the owner's to read.
 */
async function readableAccount(
  ctx: Context,
  id: string,
  outcome = "its resets aren't shown",
): Promise<Refusal | null> {
  const seen = await accountAsSeen(ctx, id);
  if (!seen.ok) return seen;
  if (!withheldFromViewer(seen.value)) return null;
  return {
    ok: false,
    error: "not_readable",
    message: seen.value.viewUnavailable
      ? `This account couldn't be read on the last check, so ${outcome}.`
      : `You may not read this account, so ${outcome}.`,
  };
}
type Refusal = Extract<Result<never>, { ok: false }>;

export async function resetCreditsAsSeen(ctx: Context, id: string) {
  return (await readableAccount(ctx, id)) ?? control<ResetCredits>(ctx, path(id, "resets"));
}
export async function resetAttemptAsSeen(ctx: Context, id: string) {
  return (
    (await readableAccount(ctx, id)) ??
    control<ResetAttempt | null>(ctx, path(id, "resets/attempt"))
  );
}
export const resetCredits = query(
  {
    description:
      "Read current Codex reset credits or Claude reset grants, including IDs, expiry, supported windows and whether Claude permits use now. Only the pool owner can read them, and only for an account they may read.",
    input: accountInput,
  },
  async (ctx: Context, { id }) => resetCreditsAsSeen(ctx, id),
);
export const resetAttempt = query(
  {
    description:
      "Read this account's latest durable reset attempt after a lost reply, reload or device change. Returns the original request and credit IDs, outcome, follow-up flags and provider retry deadline. Reading never retries or spends. Only the pool owner can read it, and only for an account they may read.",
    input: accountInput,
  },
  async (ctx: Context, { id }) => resetAttemptAsSeen(ctx, id),
);
/**
 * Spending follows the account's read rule too. The gate runs before the pool is asked, so for an
 * account the caller may not read every credit id, and every state the account is in, gets the
 * same refusal; and without a credit id they may read, a spend there would be blind anyway.
 */
export async function useResetAsSeen(
  ctx: Context,
  input: {
    readonly id: string;
    readonly creditId: string;
    readonly requestId: string;
    readonly kind?: string | undefined;
    readonly scope?: { readonly kind: string; readonly id?: string | undefined } | undefined;
  },
) {
  const { id, creditId, requestId, kind, scope } = input;
  return (
    (await readableAccount(ctx, id, "its resets can't be spent")) ??
    control<ResetResult>(ctx, path(id, "resets/use"), {
      method: "POST",
      body: {
        creditId,
        requestId,
        ...(kind === undefined ? {} : { kind }),
        ...(scope === undefined ? {} : { scope }),
      },
    })
  );
}
export const useReset = mutation(
  {
    description:
      "Spend the selected banked reset. Read resetCredits first, and copy the chosen credit's kind and scope here: the pool then refuses, unspent, a credit of any other kind, so a weekly reset is never spent as a model's or the other way round. Supply a fresh UUID requestId for one intended spend and reuse it unchanged for every retry. If the outcome is unknown, never start another spend. Confirmed redemptions retain separate cooldown-cleared and usage-refresh-queued results. Only the pool owner can do this, and only for an account they may read.",
    approval: always(),
    input: object({
      id: string({ minLength: 1 }),
      creditId: string({ minLength: 1 }),
      requestId: string({ minLength: 1 }),
      kind: string().optional(),
      scope: object({ kind: string(), id: string().optional() }).optional(),
    }),
  },
  async (ctx: Context, input) => useResetAsSeen(ctx, input),
);
