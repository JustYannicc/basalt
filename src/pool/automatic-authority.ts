import {
  automaticEvidence,
  consumeAutomaticAttempt,
  decodeAutomaticBudget,
  finishAutomaticAttempt,
  type AutomaticBudget,
} from "./automatic-recovery.ts";
import { RecoveryRefused, type AutomaticApproval } from "./recovery-approval.ts";
import { validProbeTarget } from "./availability-config.ts";
import {
  legacyRestartReplyMs,
  readRecoveryReceipt,
  type RecoveryOutcome,
  type RecoveryReceipt,
} from "./runtime-recovery.ts";

export const automaticBudgetKey = "runtime-recovery-v1:automatic-budget";
const budgetKey = automaticBudgetKey;
interface Storage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: AutomaticBudget | RecoveryReceipt): Promise<void>;
}

/** RuntimeRecovery serializes this authority with manual recovery and the lifecycle stop guard. */
export function automaticRecoveryAuthority(
  storage: Storage,
  enabledTarget: string | undefined,
  observe: (pool: string) => Promise<string>,
  now = Date.now,
) {
  return {
    async check(approval: AutomaticApproval) {
      if (!validProbeTarget(enabledTarget) || approval.pool !== enabledTarget)
        throw new RecoveryRefused(403);
      if ((await observe(approval.pool)) !== "view-transport") throw new RecoveryRefused(409);
    },
    async consume(approval: AutomaticApproval) {
      if (
        !/^[a-f0-9]{64}$/.test(approval.selection) ||
        approval.samples.some((s) => s.selection !== approval.selection) ||
        automaticEvidence(approval.samples, now()) !== "eligible"
      )
        throw new RecoveryRefused(409);
      const retained = await storage.get<unknown>(budgetKey);
      let state = retained === undefined ? undefined : decodeAutomaticBudget(retained);
      const unrecorded: string[] = [];
      for (const attempt of state?.attempts ?? []) {
        if (attempt.status !== "started") continue;
        const receipt = await readRecoveryReceipt(storage, attempt.operationId, now());
        if (
          receipt?.status === "ready" ||
          receipt?.status === "failed" ||
          receipt?.status === "expired"
        )
          state = finishAutomaticAttempt(state, attempt.operationId, receipt.status);
        // An attempt is recorded before its started receipt, and `begin` returns, letting the stop
        // run, only once that receipt's write succeeds: a lost write throws inside `begin`, and a
        // reset between the two ends the call before the stop. So an attempt with no receipt
        // stopped nothing, and past the same bound nothing of it can still run. It used to hold
        // automatic recovery for ever; it now ends on purpose, as its own outcome.
        else if (receipt === undefined && now() - attempt.at > legacyRestartReplyMs) {
          state = finishAutomaticAttempt(state, attempt.operationId, "expired-without-receipt");
          unrecorded.push(attempt.operationId);
        }
      }
      // No receipt carries this close, so it is kept even if this attempt is refused, and its
      // line is written once.
      if (state && unrecorded.length) {
        await storage.put(budgetKey, state);
        for (const operationId of unrecorded)
          console.warn("POOL_RECOVERY_ATTEMPT_EXPIRED", { operationId });
      }
      await storage.put(budgetKey, consumeAutomaticAttempt(state, approval, now()));
    },
    async finish(operationId: string, status: RecoveryOutcome) {
      await storage.put(
        budgetKey,
        finishAutomaticAttempt(await storage.get(budgetKey), operationId, status),
      );
    },
  };
}
