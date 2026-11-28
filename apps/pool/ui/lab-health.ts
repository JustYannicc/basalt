import type { Account } from "../contract.ts";

// Account health as the host's Accounts list judges it, so the App tab never says something the
// Accounts tab contradicts. Only the provider app's own view is used; the pool's copy says nothing.

type Check = { readonly status: string; readonly current: boolean };

/**
 * The account's one check by the Accounts list's rule: its own sign-in check first, else the apps'
 * checks with a current result before an outdated one, the worst of them first. `withheld` when the
 * source gives this viewer no health, `none` when nothing has checked the account yet.
 */
export function hostCheck(account: Account): Check | "withheld" | "none" {
  const view = account.nativeView;
  if (view?.state !== "available" || !view.canInspect) return "withheld";
  const driver = view.health.driver?.check ?? null;
  if (driver !== null) return driver;
  const checks = view.health.apps.flatMap((entry) => (entry.check === null ? [] : [entry.check]));
  const rank = (check: Check) => (check.current ? 0 : 2) + (check.status === "healthy" ? 1 : 0);
  return [...checks].sort((a, b) => rank(a) - rank(b))[0] ?? "none";
}

/** Signed out or refused by its current check: the account can't serve, whatever the pool's copy says. */
const refused = new Set(["credentials_rejected", "forbidden"]);

/** Whether the account serves requests now, by the pool's own state and the host's current check. */
export function isServing(account: Account) {
  if (account.state !== "active" || account.credentialFailure !== undefined) return false;
  const check = hostCheck(account);
  return typeof check === "string" || !check.current || !refused.has(check.status);
}

export type LabHealth =
  | { readonly kind: "healthy"; readonly accounts: number }
  | {
      readonly kind: "problem";
      readonly count: number;
      readonly signIn: boolean;
      /** The one account to open on the Accounts page, when exactly one has a problem. */
      readonly account: string | null;
    }
  | {
      readonly kind: "mixed";
      readonly healthy: number;
      readonly outdated: number;
      readonly unchecked: number;
    };

/**
 * One chip for a lab. A problem counts only from a current check, as the Accounts list shows it;
 * an outdated check reads "not rechecked", and an account whose source withholds its health is
 * left out rather than called unchecked. Null when nothing about the lab's health is known.
 */
export function labHealth(accounts: readonly Account[]): LabHealth | null {
  const checks = accounts.map((account) => ({ account, check: hostCheck(account) }));
  const problems = checks.filter(
    ({ check }) => typeof check !== "string" && check.current && check.status !== "healthy",
  );
  if (problems.length > 0)
    return {
      kind: "problem",
      count: problems.length,
      signIn: problems.every(
        ({ check }) => typeof check !== "string" && check.status === "credentials_rejected",
      ),
      account: problems.length === 1 ? (problems[0]!.account.nativeAccountId ?? null) : null,
    };
  const healthy = checks.filter(
    ({ check }) => typeof check !== "string" && check.current && check.status === "healthy",
  ).length;
  const outdated = checks.filter(({ check }) => typeof check !== "string" && !check.current).length;
  const unchecked = checks.filter(({ check }) => check === "none").length;
  if (healthy + outdated + unchecked === 0) return null;
  if (healthy === accounts.length) return { kind: "healthy", accounts: healthy };
  return { kind: "mixed", healthy, outdated, unchecked };
}

export function healthText(health: LabHealth) {
  if (health.kind === "healthy") return health.accounts === 1 ? "Healthy" : "All healthy";
  if (health.kind === "problem")
    return `${health.count} ${health.count === 1 ? "needs" : "need"} ${health.signIn ? "sign-in" : "attention"}`;
  return [
    health.healthy > 0 && `${health.healthy} healthy`,
    health.outdated > 0 && `${health.outdated} not rechecked`,
    health.unchecked > 0 && `${health.unchecked} not checked`,
  ]
    .filter((part): part is string => typeof part === "string")
    .join(" · ");
}
