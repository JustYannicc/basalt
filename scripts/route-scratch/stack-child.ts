/**
 * A destroy's time budget, and the stack's run inside it. The stack runs as a child of this run in
 * a process group of its own. A destroy's group is ended once its share of the budget is spent, so
 * the by-name delete and its read-back always keep theirs.
 */
import { spawn } from "node:child_process";
import { basename } from "node:path";

/**
 * When a destroy's last stage request must have ended, counted from the step's start so the
 * stack's own destroy spends from it too. The stage caller starts no request that would end after
 * it, so the step's limit never cuts a delete.
 */
export const teardownBudgetMs = 8 * 60_000;
/** What the stack's own destroy leaves of the budget to the by-name delete and its read-back. */
export const byNameShareMs = 4 * 60_000;

/** When the stack's own destroy is ended, for a destroy whose last request ends by `deadline`. */
export const stackDestroyEnd = (deadline: number) => deadline - byNameShareMs;

/** The stack's own destroy ran past its share of the budget and was ended. */
export class StackCut extends Error {
  constructor() {
    super("The scratch stack's destroy ran past its share of the budget and was ended");
    this.name = "StackCut";
  }
}

/**
 * Runs a command in a process group of its own and, given `endAt` (epoch milliseconds), ends the
 * whole group there, rejecting with `StackCut`. Whatever the group still holds when the command
 * exits is ended too, so everything in its group ends with it. A process that leaves the group
 * (setsid) is not followed. Its output can carry account details and is never kept; it is drained
 * so the command never blocks on a full pipe.
 */
export function runStack(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly endAt?: number | undefined;
    readonly now?: () => number;
  },
): Promise<void> {
  const now = options.now ?? Date.now;
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.resume();
    child.stderr.resume();
    // A detached child leads its own group, whose id is its pid.
    const group = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group has already ended.
      }
    };
    let cut = false;
    const timer =
      options.endAt === undefined
        ? undefined
        : setTimeout(
            () => {
              cut = true;
              group("SIGKILL");
            },
            Math.max(0, options.endAt - now()),
          );
    // An interrupt of this run reaches the group, which it would not on its own.
    const signals = ["SIGINT", "SIGTERM"] as const;
    const pass = Object.fromEntries(signals.map((signal) => [signal, () => group(signal)]));
    for (const signal of signals) process.once(signal, pass[signal]!);
    let settled = false;
    const settle = (failure?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const signal of signals) process.removeListener(signal, pass[signal]!);
      group("SIGKILL");
      if (failure) reject(failure);
      else resolve();
    };
    child.once("error", () => settle(new Error(`${basename(command)} could not start`)));
    child.once("exit", (code, signal) =>
      settle(
        cut
          ? new StackCut()
          : code === 0
            ? undefined
            : new Error(`${basename(command)} failed with ${signal ?? `exit ${code}`}`),
      ),
    );
  });
}
