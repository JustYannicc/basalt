import {
  decodeSelectedAccountView,
  type AccountCheckContext,
  type AppCalls,
  type AuthMethods,
  type SelectedAccountView,
} from "apps";
import type { Account, PoolView, Provider } from "./contract.ts";
type ReadAccount = Pick<AccountCheckContext<AuthMethods>["account"], "id" | "read">;
interface Context {
  readonly app: {
    readonly accounts: Readonly<Record<string, ReadAccount | readonly ReadAccount[]>>;
  };
  readonly apps: AppCalls;
}

/** Provider presentation comes only from the exact saved source, never a similar app's name. */
export async function providerAccountView(ctx: Context, view: PoolView): Promise<PoolView> {
  const ids = [
    ...new Set(
      view.accounts.flatMap((account) =>
        typeof account.nativeAccountId === "string" ? [account.nativeAccountId] : [],
      ),
    ),
  ];
  return (await readProviderAccountViews(ctx, ids))(view);
}

/** Start exact source reads beside the independent pool-control request. */
export async function readProviderAccountViews(
  ctx: Context,
  idsToRead?: readonly string[],
): Promise<(view: PoolView) => PoolView> {
  const selected = Object.entries(ctx.app.accounts).flatMap(([slot, accounts]) =>
    slot === "pool" ? [] : "read" in accounts ? [accounts] : accounts,
  );
  const ids = idsToRead ?? selected.map((account) => account.id);
  const reads = new Map<string, SelectedAccountView>();
  const resolved = new Set<string>();
  /** Accounts whose source read failed twice on this load: withheld, but not refused. */
  const failed = new Set<string>();
  for (let start = 0; start < ids.length; start += 8) {
    await Promise.all(
      ids.slice(start, start + 8).map(async (id) => {
        const account = selected.find((candidate) => candidate.id === id);
        if (account === undefined) return;
        const attempt = async () => {
          const binding = await account.read();
          if (binding.state === "denied") {
            reads.set(id, binding);
            return;
          }
          // Unresolved source choices retain today's presentation. They never choose a first match.
          const source = binding.sourceConnection;
          if (source === undefined) {
            if (!binding.canInspect) reads.set(id, binding);
            return;
          }
          if (source.account !== account.id) throw new Error("The source selection changed");
          const value = decodeSelectedAccountView(
            await ctx.apps.call({
              connection: source.connection,
              target: source.target,
              tool: "accountView",
              kind: "query",
              input: { account: source.account },
            }),
          );
          if (
            value.account.id !== account.id ||
            (value.state === "available" && value.sourceApp.id !== source.target)
          )
            throw new Error("The source account view changed");
          reads.set(id, value);
          resolved.add(id);
        };
        // A refused or interrupted source read must not reveal its old allowance via a fallback.
        const withhold = (error: unknown) => {
          reads.set(id, { state: "denied", account: { id: account.id } });
          if (reportedFailure(error)) failed.add(id);
        };
        try {
          await attempt();
        } catch (error) {
          // Only a failure gets one more attempt, at once, so a dropped connection doesn't withhold
          // an account for the whole load: at most one extra read of this one account. Every
          // refusal withholds at once, and the retry's own answer decides the mark.
          if (!reportedFailure(error)) return withhold(error);
          await attempt().catch(withhold);
        }
      }),
    );
  }
  return (view) => {
    const accounts = view.accounts.map((account): Account => {
      if (account.nativeAccountId === undefined) return account;
      if (account.nativeAccountId === null) return withheldAccount(account);
      const nativeView = reads.get(account.nativeAccountId);
      const bound = selected.some((candidate) => candidate.id === account.nativeAccountId);
      if (nativeView === undefined)
        return bound ? account : withheldAccount({ ...account, nativeAccountId: null });
      const attached = { ...account, nativeView };
      if (nativeView.state === "denied" || !nativeView.canInspect)
        return withheldAccount(
          failed.has(account.nativeAccountId)
            ? { ...attached, viewUnavailable: true as const }
            : attached,
        );
      return { ...attached, label: nativeView.account.label };
    });
    const providers = view.providers.map((provider): Provider => {
      const sources = accounts.flatMap((account) =>
        account.provider === provider.id &&
        account.nativeView?.state === "available" &&
        account.nativeAccountId !== undefined &&
        account.nativeAccountId !== null &&
        resolved.has(account.nativeAccountId)
          ? [account.nativeView.sourceApp]
          : [],
      );
      const source = sources[0];
      if (source === undefined) return provider;
      const presentation = JSON.stringify([source.name, source.icons ?? []]);
      // Several instances can serve one lab. A conflicting brand has no single honest lab mark.
      if (
        !sources.every((entry) => JSON.stringify([entry.name, entry.icons ?? []]) === presentation)
      )
        return provider;
      return {
        ...provider,
        name: source.name,
        ...(source.icons === undefined ? {} : { icons: source.icons }),
      };
    });
    return { ...view, accounts, providers };
  };
}

/**
 * The host throws its refusals as well as its failures. Only its two answers for a failure count as
 * one: a read that "failed" (lost between this app and the host, or a fault in the host's reading)
 * and a source call whose outcome is unknown. Anything else, including a throw it doesn't name, is a
 * refusal, because marking one would tell a refused viewer something about the account. The host
 * also reports some of its own storage failures as "stale" or "denied", the answers it gives real
 * refusals; those stay refusals until the host tells them apart.
 */
function reportedFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("_tag" in error) || !("reason" in error))
    return false;
  return (
    (error._tag === "SelectedAccountReadFailed" && error.reason === "failed") ||
    (error._tag === "AppCallFailed" && error.reason === "outcome_unknown")
  );
}

/** Keep membership while withholding identity, allowance and state. */
function withheldAccount(account: Account): Account {
  const {
    collection: _collection,
    usageCredits: _credits,
    usageRouting: _routing,
    credentialFailure: _failure,
    ...member
  } = account;
  return {
    ...member,
    // Home reports a cooldown and a refused sign-in alike, as unavailable; its message and the
    // routing say which and why. None of it is this viewer's to see, so none is made up either.
    state: "withheld",
    message: null,
    label: account.nativeView?.state === "available" ? account.nativeView.account.label : "Account",
    plan: null,
    windows: [],
    observedAt: null,
    staleAt: null,
    freshness: "never",
    readingFailed: false,
    nextReadAt: null,
    earliestResetAt: null,
    bankedResets: null,
  };
}
