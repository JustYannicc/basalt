import { mutation, object, query, string, type QueryContext } from "apps";
import { always, never } from "apps/operations/approval";
import type { Account } from "./contract.ts";
import type { ResetAttempt, ResetCredits, ResetResult } from "./action-contract.ts";
import { requirements } from "./requirements.ts";
type Context = QueryContext<typeof requirements>;
import { accountAsSeen } from "./account-as-seen.ts";
import { control } from "./control.ts";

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
export const clearCooldown = mutation(
  {
    description:
      "Clear this account's routing cooldown after a quota refusal. Does not reset provider quota or resume a paused account. Only the pool owner can do this.",
    approval: never(),
    input: accountInput,
  },
  async (ctx: Context, { id }) =>
    control<{ cleared: boolean }>(ctx, path(id, "cooldown/clear"), { method: "POST" }),
);
export const resetCredits = query(
  {
    description:
      "Read current Codex reset credits or Claude reset grants, including IDs, expiry, supported windows and whether Claude permits use now. Only the pool owner can read them.",
    input: accountInput,
  },
  async (ctx: Context, { id }) => control<ResetCredits>(ctx, path(id, "resets")),
);
export const resetAttempt = query(
  {
    description:
      "Read this account's latest durable reset attempt after a lost reply, reload or device change. Returns the original request and credit IDs, outcome, follow-up flags and provider retry deadline. Reading never retries or spends. Only the pool owner can read it.",
    input: accountInput,
  },
  async (ctx: Context, { id }) => control<ResetAttempt | null>(ctx, path(id, "resets/attempt")),
);
export const useReset = mutation(
  {
    description:
      "Spend the selected banked reset. Read resetCredits first, and copy the chosen credit's kind and scope here: the pool then refuses, unspent, a credit of any other kind, so a weekly reset is never spent as a model's or the other way round. Supply a fresh UUID requestId for one intended spend and reuse it unchanged for every retry. If the outcome is unknown, never start another spend. Confirmed redemptions retain separate cooldown-cleared and usage-refresh-queued results. Only the pool owner can do this.",
    approval: always(),
    input: object({
      id: string({ minLength: 1 }),
      creditId: string({ minLength: 1 }),
      requestId: string({ minLength: 1 }),
      kind: string().optional(),
      scope: object({ kind: string(), id: string().optional() }).optional(),
    }),
  },
  async (ctx: Context, { id, creditId, requestId, kind, scope }) =>
    control<ResetResult>(ctx, path(id, "resets/use"), {
      method: "POST",
      body: {
        creditId,
        requestId,
        ...(kind === undefined ? {} : { kind }),
        ...(scope === undefined ? {} : { scope }),
      },
    }),
);
