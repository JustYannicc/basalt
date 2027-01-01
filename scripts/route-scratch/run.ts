/**
 * The workflow's entry for one scratch-stage operation (`operate.ts`). Applying and destroying go
 * only through the release entry, which never lets a deploy redeploy the shared State store (the
 * Alchemy CLI's `--yes` can), and its output stays out of the log. Every failure, whatever raised
 * it, is printed only through `publicFailure`.
 */
import { fileURLToPath } from "node:url";
import { defaultIdleMs, runChecks } from "./checks.ts";
import { scratchAccount, type Account } from "./cloudflare.ts";
import { cutDeploy, exitDestroy, exitRun, exitStage, pageGuard } from "./exit-run.ts";
import { operate, publicFailure } from "./operate.ts";
import { guard, type Mode, type Stage } from "./settings.ts";
import { runStack, StackCut, teardownBudgetMs } from "./stack-child.ts";

const cloud = fileURLToPath(new URL("../../.upstream/apps/hosted/cloud", import.meta.url));

/**
 * The release entry's run of this stage's stack, from `cwd`. A destroy is given `endAt`: the
 * stack's run is ended there, with its whole process group. `program` is the release entry; a test
 * names its own.
 */
export function releaseStack(
  cwd: string,
  program: readonly [string, ...string[]] = ["bun", "../../../../scripts/release/deploy.ts"],
) {
  const [command, ...entry] = program;
  return async function stack(
    action: "deploy" | "destroy",
    stage: Stage,
    signingKey: string,
    endAt?: number,
  ) {
    try {
      await runStack(
        command,
        [
          ...entry,
          action,
          "--stage",
          stage,
          "--config",
          "../../../../scripts/route-scratch/stack.ts",
        ],
        {
          cwd,
          env: { ...process.env, ALCHEMY_STAGE: stage, ROUTE_SCRATCH_SIGNING_KEY: signingKey },
          endAt,
        },
      );
    } catch (error) {
      // A cut is this run's own closed words.
      if (error instanceof StackCut) throw error;
      // Provider failures can carry account details; only the step's name is published.
      throw new Error(`The scratch stack's ${action} failed; no provider output was published`);
    }
  };
}

/**
 * The stack one operation runs. Stage 2's deploy builds the pool image and is cut at its own limit
 * (`cutDeploy`), so the run step's worst case is that limit plus the summed check deadlines.
 * Stage 1's stack is passed through unchanged.
 */
export const operationStack = (stack: ReturnType<typeof releaseStack>, exitNode: boolean) =>
  exitNode ? cutDeploy(stack) : stack;

/**
 * The stage's account for one operation, made with the deadline a destroy sets. Stage 2's run step
 * reads it behind `pageGuard`, so no more than that step was measured for; every other operation,
 * a destroy above all, reads it in full, so a grown account never stops a teardown.
 */
export function stageAccount(
  account: Omit<Account, "deadline">,
  stage: Stage,
  mode: Mode,
  exitNode: boolean,
  log: (line: string) => void,
) {
  const guarded = exitNode && mode === "run";
  const fetcher = guarded ? pageGuard(account.fetcher ?? globalThis.fetch, log) : account.fetcher;
  return (deadline?: number) =>
    scratchAccount(
      {
        ...account,
        ...(fetcher ? { fetcher } : {}),
        ...(deadline === undefined ? {} : { deadline }),
      },
      stage,
    );
}

// Only the workflow's own run operates the stage; an import (a test's) starts nothing.
if (import.meta.main) {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const idleMs = Number(process.env.ROUTE_SCRATCH_IDLE_MS ?? defaultIdleMs);
  try {
    const { stage, mode } = guard(process.env, { credentialsLoaded: true });
    if (!accountId || !token) throw new Error("Missing Cloudflare credential");
    const exit = await exitStage(stage, mode, process.env);
    // The release entry's child inherits this environment, so the stack reads its inputs there.
    if (exit) Object.assign(process.env, exit.stackEnv);
    const stack = releaseStack(cloud);
    const log = (line: string) => console.log(line);
    const account = stageAccount({ accountId, token }, stage, mode, exit !== undefined, log);
    try {
      const passed =
        exit && mode === "destroy"
          ? await exitDestroy({ exit, account, stack: operationStack(stack, true), log })
          : await operate(stage, mode, {
              account: account(mode === "destroy" ? Date.now() + teardownBudgetMs : undefined),
              stack: operationStack(stack, exit !== undefined),
              checks: (origin, key) =>
                exit?.prepared
                  ? exitRun({
                      origin,
                      key,
                      boat: exit.boat,
                      name: exit.name,
                      stage: exit.prepared,
                      log: (line) => console.log(line),
                      idleMs,
                    })
                  : runChecks({ origin, key, idleMs }),
              log,
              ...(exit ? { outside: exit.outside } : {}),
            });
      if (!passed) process.exitCode = 1;
    } finally {
      await exit?.prepared?.authority.remove();
    }
  } catch (error) {
    console.error(publicFailure(error, [accountId, token, process.env.BOAT_API_TOKEN]));
    process.exitCode = 1;
  }
}
