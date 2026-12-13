/**
 * One scratch-stage operation: `deploy` (deploy, then read back what it made), `run` (deploy, then the
 * checks), or `destroy` (the stack's own destroy, then a delete of anything the stage still owns by
 * name, then a read-back that nothing is left). The workflow always follows deploy and run with
 * destroy, so nothing outlives the job.
 *
 * What it prints is public: pass or fail, counts and kinds. Never a name holding the account, a host
 * or an id, and a failure is published only through `publicFailure`.
 */
import { randomBytes } from "node:crypto";
import {
  counts,
  deployed,
  inert,
  stopRecord,
  TeardownStopped,
  type ScratchAccount,
} from "./cloudflare.ts";
import type { CheckOutcome } from "./checks.ts";
import type { Mode, Stage } from "./settings.ts";
import { StackCut, stackDestroyEnd } from "./stack-child.ts";

export interface OperateDependencies {
  /** The stage's account, through the shared stage caller (cloudflare.ts). */
  readonly account: ScratchAccount;
  /**
   * The release entry with this stage's stack; a failure carries no provider output. Given `endAt`,
   * the stack's run is ended there and rejects with `StackCut`.
   */
  readonly stack: (
    action: "deploy" | "destroy",
    stage: Stage,
    signingKey: string,
    endAt?: number,
  ) => Promise<void>;
  readonly checks: (origin: string, signingKey: string) => Promise<Record<string, CheckOutcome>>;
  readonly log: (line: string) => void;
  /** What a stage holds outside Cloudflare (the exit-node run's Boat machine), read back by name and by each id the job recorded. */
  readonly outside?: {
    readonly remains: () => Promise<boolean>;
    readonly remove: () => Promise<void>;
  };
}

/**
 * Deletes what the stage still holds outside Cloudflare and reads it back. Whether anything is left;
 * a read that fails counts as left, so a destroy never passes on what it could not see.
 */
async function outsideLeft(deps: OperateDependencies) {
  if (!deps.outside) return false;
  let left = true;
  try {
    if (await deps.outside.remains())
      await deps.outside
        .remove()
        .catch(() => deps.log(JSON.stringify({ outsideDelete: "failed" })));
    left = await deps.outside.remains();
  } catch {
    deps.log(JSON.stringify({ outsideReadBack: "failed" }));
  }
  deps.log(JSON.stringify({ outsideLeft: left }));
  return left;
}

async function deploy(stage: Stage, signingKey: string, deps: OperateDependencies) {
  // Only what runs makes the stage exist: its own image repository alone is inert, and the deploy
  // pushes to that same repository.
  const before = await deps.account.inventory();
  if (!inert(before)) throw new Error("The stage still holds resources; destroy it first");
  await deps.stack("deploy", stage, signingKey);
  const after = await deps.account.inventory();
  deps.log(JSON.stringify({ deployed: counts(after) }));
  if (!deployed(after, stage)) throw new Error("The deployed stage is missing a named resource");
}

async function destroy(stage: Stage, deps: OperateDependencies) {
  // The stack's own state is local to this runner; a destroy in a later job finds none, so whatever
  // the stage still owns by name is deleted after it either way, inside the share of the budget the
  // stack's destroy leaves it.
  const { deadline } = deps.account;
  await deps
    .stack(
      "destroy",
      stage,
      randomBytes(32).toString("hex"),
      deadline === undefined ? undefined : stackDestroyEnd(deadline),
    )
    .catch((error: unknown) =>
      deps.log(
        JSON.stringify({
          stackDestroy:
            error instanceof StackCut
              ? "cut at its share of the budget; deleting by name"
              : "failed; deleting by name",
        }),
      ),
    );
  // Every exit prints the teardown's record of closed facts, a stop's included. What the stage
  // holds outside Cloudflare is deleted and read back whether or not the teardown stopped.
  const { passed, record } = await deps.account.destroy().catch(async (error: unknown) => {
    if (error instanceof TeardownStopped) deps.log(JSON.stringify({ teardown: error.record }));
    await outsideLeft(deps);
    throw error;
  });
  deps.log(JSON.stringify({ teardown: record }));
  const left = await outsideLeft(deps);
  if (!passed || left) throw new Error("Scratch resources remain after destroy");
}

/** Whether the operation passed. A refusal or a provider failure throws. */
export async function operate(stage: Stage, mode: Mode, deps: OperateDependencies) {
  if (mode === "destroy") {
    await destroy(stage, deps);
    return true;
  }
  // Made for this run only: it signs the run's envelopes, lives in the Worker's secret binding, and
  // is never written anywhere else.
  const signingKey = randomBytes(32).toString("hex");
  await deploy(stage, signingKey, deps);
  if (mode !== "run") return true;
  const results = await deps.checks(await deps.account.origin(), signingKey);
  const named = (outcome: CheckOutcome) =>
    Object.entries(results)
      .filter(([, result]) => result === outcome)
      .map(([name]) => name);
  deps.log(
    JSON.stringify({
      checks: Object.keys(results).length,
      failed: named("failed"),
      timedOut: named("timed out"),
      notRun: named("not run"),
    }),
  );
  return Object.values(results).every((result) => result === "passed");
}

/**
 * A failure as the log may show it: its first line, with the account id, the token and anything
 * else secret cut out, whatever raised it (this code, the provider or the runtime). A stop of the
 * stage caller adds the record of closed facts it carries.
 */
export function publicFailure(error: unknown, secrets: readonly (string | undefined)[]) {
  const text = (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
  const stop = stopRecord(error);
  let line = JSON.stringify({
    routeScratch: "failed",
    reason: text.slice(0, 200),
    ...(stop === undefined ? {} : { stop }),
  });
  for (const secret of secrets)
    if (secret && secret.length >= 4) line = line.split(secret).join("[redacted]");
  return line;
}
