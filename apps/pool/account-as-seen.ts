import type { Account, PoolView } from "./contract.ts";
import { control, type Result } from "./control.ts";
import { readProviderAccountViews } from "./provider-account-view.ts";

type Viewer = Parameters<typeof control>[0] & Parameters<typeof readProviderAccountViews>[0];

/**
 * One pool account as this viewer is shown it in the pool view: its figures only when they may
 * read it. `current` stands in for the pool's copy when the caller has just read the account
 * again. Whose account it is comes from the pool view; without that, the account is withheld.
 */
export async function accountAsSeen(
  ctx: Viewer,
  id: string,
  current?: Account,
): Promise<Result<Account>> {
  const pool = await control<PoolView>(ctx, "/pool");
  const listed = pool.ok ? pool.value.accounts.find((account) => account.id === id) : undefined;
  const account = current ?? listed;
  if (account === undefined)
    return pool.ok
      ? { ok: false, error: "not_found", message: "This account is not in this pool." }
      : pool;
  // An answer read again carries no identity; only the pool view says whose account it is.
  const { nativeAccountId: _id, viewUnavailable: _unread, ...figures } = account;
  const shown: Account = !pool.ok
    ? { ...figures, nativeAccountId: null, viewUnavailable: true }
    : listed === undefined
      ? { ...figures, nativeAccountId: null }
      : {
          ...figures,
          ...(listed.nativeAccountId === undefined
            ? {}
            : { nativeAccountId: listed.nativeAccountId }),
          ...(listed.viewUnavailable ? { viewUnavailable: true as const } : {}),
        };
  const native = shown.nativeAccountId;
  const present = await readProviderAccountViews(ctx, typeof native === "string" ? [native] : []);
  const view: PoolView = pool.ok
    ? { ...pool.value, accounts: [shown] }
    : { isOwner: false, providers: [], accounts: [shown] };
  return { ok: true, value: present(view).accounts[0]! };
}
