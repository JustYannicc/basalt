/** What a plan prints when the pool Worker's identity can't be read: the plan itself is unchanged. */
export const unreadIdentityLine = "Pool Worker identity: could not be read for this plan.";

interface IdentityModule {
  poolWorkerIdentityLine(root: string): string;
}

/**
 * The line every plan prints: which identity the pool Worker it would upload has. It never
 * rejects, so neither a failed import nor a failed read can change the plan's digest, rows or
 * outcome; either prints the fixed line instead.
 */
export const planIdentityLine = (
  root: string,
  load: () => Promise<IdentityModule> = () => import("../pool-worker-revision.ts"),
): Promise<string> =>
  Promise.resolve()
    .then(load)
    .then((module) => module.poolWorkerIdentityLine(root))
    .catch(() => unreadIdentityLine);
