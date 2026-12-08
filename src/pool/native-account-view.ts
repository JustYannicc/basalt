import type { PoolView } from "../../apps/pool/contract.ts";
import type { NativeAccountIdentities } from "./membership-state.ts";
import { homeReferences } from "./home-references.ts";

/**
 * Identity annotation never changes membership or routing, even when the source is ambiguous.
 * Without `membership` the identity read failed, so no account can be bound and every one is
 * withheld. Each is marked as a read that failed: the failure is the pool's, says the same of every
 * account, and every viewer is already shown every member, so it tells nobody anything new.
 */
export function nativeAccountView(
  view: PoolView,
  membership: NativeAccountIdentities | undefined,
): PoolView {
  if (membership === undefined)
    return {
      ...view,
      accounts: view.accounts.map((account) => ({
        ...account,
        nativeAccountId: null,
        viewUnavailable: true as const,
      })),
    };
  if (membership.native === false) return view;
  const identities = new Map<string, Set<string>>();
  for (const account of membership.accounts) {
    if (account.homeReference === null) continue;
    for (const reference of homeReferences(account.homeReference)) {
      const found = identities.get(reference) ?? new Set<string>();
      found.add(account.account);
      identities.set(reference, found);
    }
  }
  return {
    ...view,
    accounts: view.accounts.map((account) => {
      const found = identities.get(account.id);
      return {
        ...account,
        nativeAccountId: found?.size === 1 ? [...found][0]! : null,
      };
    }),
  };
}
