import type { PoolView } from "../contract.ts";
import { plural } from "./summary-format.ts";

/** Older server replies contained only subscriptions; current replies preserve every member. */
export function overviewAccounts(view: PoolView | undefined) {
  if (!view) return [];
  if (view.subscriptionAccountIds === undefined) return view.accounts;
  const ids = new Set(view.subscriptionAccountIds);
  return view.accounts.filter((account) => ids.has(account.id));
}

/**
 * The pool's accounts of one lab, or of every lab for null. Every section counts accounts through
 * this, so two sections never disagree about how many a lab has.
 */
export const labAccounts = (view: PoolView | undefined, lab: string | null) =>
  overviewAccounts(view).filter((account) => lab === null || account.provider === lab);

/** "3 accounts in pool"; null until the pool view arrives, so loading never reads as none. */
export function accountsInPoolText(view: PoolView | undefined, lab: string) {
  if (view === undefined) return null;
  const count = labAccounts(view, lab).length;
  return count === 0 ? "No account in pool" : plural(count, "account in pool", "accounts in pool");
}
