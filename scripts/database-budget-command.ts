import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  checkDatabaseBackends,
  databaseVerificationOverallMs,
} from "./database-budget-postgres.ts";
import {
  bounded,
  liveDeadline,
  openDeploymentReadiness,
  pause,
  readinessRetryMs,
  ReadinessConnectionError,
  readyAfterAdoption,
  withinDeadline,
  type DeploymentReadiness,
  type ReadinessCalls,
} from "./database-budget-readiness.ts";
import { decodeRuntimeReady } from "../src/pool/deployment-readiness.ts";
import { readinessWaitMs } from "../src/pool/readiness-budget.ts";
import {
  DatabaseBudgetFailure,
  safeDatabaseError,
  type BudgetReceipt,
} from "./database-budget-receipt.ts";

export const databaseVerificationCommandMs = 115_000;
export const databaseReadinessCommandMs = readinessWaitMs;
type RuntimeConnection = ReadinessCalls & Pick<DeploymentReadiness, "close">;

function list(value: string | undefined) {
  const parsed: unknown = JSON.parse(value ?? "null");
  if (
    !Array.isArray(parsed) ||
    !parsed.length ||
    parsed.some((entry) => typeof entry !== "string" || !entry)
  )
    throw new Error("Database budget verification requires explicit runtime logins and databases");
  return parsed as string[];
}
async function save(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value) + "\n", { mode: 0o600 });
}

/**
 * Whether the pool Worker ran `version` before this release's apply, by the release's own record of
 * the serving uploads (`deploy.ts serving`): a plan that uploads no pool Worker leaves it out, and
 * one that does records the version it replaces. No record means no claim.
 */
export function servedBeforeApply(record: string | undefined, version: string | undefined) {
  if (!record || !version) return false;
  try {
    const { workers } = JSON.parse(readFileSync(record, "utf8")) as {
      workers?: { fqn?: unknown; version?: unknown }[];
    };
    if (!Array.isArray(workers)) return false;
    const pool = workers.find((worker) => worker.fqn === "PoolWorker");
    return pool === undefined || pool.version === version;
  } catch {
    return false;
  }
}

/**
 * The version the release deployed: the one serving the whole script, read after the apply.
 * Readiness is judged against it, so an entrypoint or controller still on the previous upload is
 * never mistaken for the release.
 */
const servedVersion =
  (source: NodeJS.ProcessEnv, script: string) =>
  async (signal: AbortSignal): Promise<string> => {
    const [{ servingVersion }, { FetchHttpClient }, { Effect, Redacted }] = await Promise.all([
      import("./release/worker-version.ts"),
      import("effect/http"),
      import("effect"),
    ]);
    return Effect.runPromise(
      servingVersion({
        accountId: source.CLOUDFLARE_ACCOUNT_ID ?? "",
        token: Redacted.make(source.CLOUDFLARE_API_TOKEN ?? ""),
        script,
      }).pipe(Effect.provide(FetchHttpClient.layer)),
      { signal },
    );
  };

export async function runDatabaseBudgetCommand(
  source: NodeJS.ProcessEnv,
  args: string[],
  adapters: {
    open?: (...args: Parameters<typeof openDeploymentReadiness>) => Promise<RuntimeConnection>;
    /** The version the deployment serves now, read for every readiness request. */
    version?: (signal: AbortSignal) => Promise<string>;
    check?: typeof checkDatabaseBackends;
    now?: () => number;
    timeout?: (milliseconds: number) => AbortSignal;
    deadline?: (
      milliseconds: number,
      phase: "command" | "receipt" | "teardown" | "retry",
    ) => ReturnType<typeof liveDeadline>;
  } = {},
) {
  const now = adapters.now ?? Date.now;
  const schedule = adapters.deadline ?? liveDeadline;
  const within = <T>(work: Promise<T>, phase: "receipt" | "teardown") =>
    withinDeadline(work, 1000, (milliseconds) => schedule(milliseconds, phase));
  const deadlines: ReturnType<typeof liveDeadline>[] = [];
  const timeout =
    adapters.timeout ??
    ((milliseconds: number) => {
      const deadline = schedule(milliseconds, "command");
      deadlines.push(deadline);
      return deadline.signal;
    });
  const open = adapters.open ?? openDeploymentReadiness;
  const check = adapters.check ?? checkDatabaseBackends;
  let readiness: RuntimeConnection | undefined;
  const startedAt = now();
  let operationStartedAt = startedAt;
  const path = source.DATABASE_BUDGET_RECEIPT ?? "";
  const candidate = source.GITHUB_SHA ?? "unknown";
  const target = {
    // The Worker's own content candidate; GITHUB_SHA is the release commit the receipt records.
    candidate: source.DATABASE_BUDGET_CANDIDATE ?? candidate,
    workerInput: source.DATABASE_BUDGET_WORKER_INPUT ?? "",
    imageHash: source.DATABASE_BUDGET_IMAGE_HASH ?? "",
  };
  const mode = args.includes("--ready") ? "ready" : "verify";
  const commandMs = mode === "ready" ? databaseReadinessCommandMs : databaseVerificationCommandMs;
  let refusals: BudgetReceipt["refusals"];
  let reconnect: ((signal: AbortSignal) => Promise<RuntimeConnection>) | undefined;
  const awaitReady = async (signal: AbortSignal) => {
    for (;;) {
      try {
        return await readyAfterAdoption(readiness!, target, {
          signal,
          pause: (until) =>
            pause(readinessRetryMs, until, (milliseconds) => schedule(milliseconds, "retry")),
          refused: (refusal) => {
            refusals = { count: (refusals?.count ?? 0) + 1, ...refusal };
          },
          // Said in its own line, so a wait that never ran is never read as one that passed, and
          // only when the release's own record of the serving upload before its apply shows this
          // one: a ready first read after an upload the platform reset onto silently is no skip.
          skipped: (ready) => {
            if (servedBeforeApply(source.DATABASE_BUDGET_SERVING, ready.version))
              console.log(
                `pool adoption wait skipped: production already runs revision ${ready.workerInput} and image ${ready.imageHash}`,
              );
            else console.log(`pool readiness passed at its first read, on upload ${ready.version}`);
          },
        });
      } catch (error) {
        // Only the bridge failing is worth a fresh one, after a pause, inside the same deadline.
        // An answer, a decode or identity error, or the deadline itself ends the wait as before.
        if (!(error instanceof ReadinessConnectionError) || !reconnect || signal.aborted)
          throw error;
        const failed = readiness;
        readiness = undefined;
        await within(failed!.close(), "teardown").catch(() => {});
        // A fresh bridge that fails to open is tried again the same way. A failed open closes
        // itself, and nothing starts once the deadline has passed.
        for (;;) {
          try {
            await pause(readinessRetryMs, signal, (milliseconds) =>
              schedule(milliseconds, "retry"),
            );
          } catch {
            throw error;
          }
          if (signal.aborted) throw error;
          try {
            readiness = await reconnect(signal);
            break;
          } catch {
            if (signal.aborted) throw error;
          }
        }
      }
    }
  };
  let receipt: BudgetReceipt = {
    candidate,
    outcome: "readiness-error",
    stage: "readiness",
    elapsedMs: 0,
    deadlineMs: mode === "ready" ? databaseReadinessCommandMs : 180_000,
    successfulSamples: 0,
    lastSampleAt: null,
    counts: null,
    runtime: null,
    sampleRuntime: null,
  };
  const contextual = (value: BudgetReceipt): BudgetReceipt => ({
    ...value,
    target,
    operationStartedAt,
    overallDeadlineMs: databaseVerificationOverallMs,
    commandDeadlineMs: commandMs,
    ...(refusals ? { refusals } : {}),
    elapsedMs: now() - operationStartedAt,
  });
  let failure: DatabaseBudgetFailure | undefined;
  try {
    const command = timeout(commandMs);
    const worker = source.DATABASE_BUDGET_WORKER;
    const previous =
      worker && mode === "verify"
        ? JSON.parse(
            await bounded(readFile(source.DATABASE_BUDGET_READY_RECEIPT ?? "", "utf8"), command),
          )
        : undefined;
    const initialReady = previous ? decodeRuntimeReady(previous.ready, target) : undefined;
    if (
      previous &&
      (!Number.isSafeInteger(previous.startedAt) ||
        !Number.isSafeInteger(previous.readyReceivedAt) ||
        previous.startedAt > previous.readyReceivedAt ||
        previous.readyReceivedAt > now())
    )
      throw new Error("Invalid readiness timing receipt");
    // The overall bound belongs to verification and starts at the readiness receipt. Waiting for
    // the controller object to adopt new code is the readiness command's own budget.
    operationStartedAt = previous?.readyReceivedAt ?? startedAt;
    receipt = contextual({ ...receipt, runtime: initialReady ?? null });
    const overallDeadline = operationStartedAt + databaseVerificationOverallMs;
    const remaining = overallDeadline - now();
    if (!Number.isFinite(remaining) || remaining <= 0)
      throw new Error("Overall verification bound expired");
    const operation = mode === "ready" ? command : AbortSignal.any([command, timeout(remaining)]);
    const startup = operation;
    if (worker) {
      reconnect = (signal) => {
        const opening = open({
          worker,
          accountId: source.CLOUDFLARE_ACCOUNT_ID ?? "",
          key: source.POOL_DEPLOYMENT_KEY ?? "",
          target,
          version: adapters.version ?? servedVersion(source, worker),
        });
        opening.then(
          (connection) => {
            if (signal.aborted) void within(connection.close(), "teardown").catch(() => {});
          },
          () => {},
        );
        return bounded(opening, signal);
      };
      readiness = await reconnect(startup);
    }
    if (mode === "ready") {
      if (!readiness) throw new Error("Readiness service missing");
      const ready = await awaitReady(startup);
      receipt = {
        ...receipt,
        outcome: "converged",
        runtime: ready,
        elapsedMs: now() - startedAt,
      };
      await within(
        save(path, { startedAt, readyReceivedAt: now(), ready, ...(refusals ? { refusals } : {}) }),
        "receipt",
      );
    } else {
      await check({
        adminUrl: source.DATABASE_BUDGET_ADMIN_URL ?? "",
        runtimeLogins: list(source.DATABASE_BUDGET_RUNTIME_LOGINS),
        databases: list(source.DATABASE_BUDGET_DATABASES),
        candidate,
        initialReady,
        readyReceivedAt: previous?.readyReceivedAt,
        overallDeadline,
        ...(readiness ? { ready: (signal: AbortSignal) => awaitReady(signal) } : {}),
        signal: operation,
        now,
        retain: async (value) => {
          receipt = contextual(value);
          await within(save(path, receipt), "receipt");
        },
      });
    }
  } catch (error) {
    if (error instanceof DatabaseBudgetFailure) receipt = error.receipt;
    else
      receipt = {
        ...receipt,
        ...safeDatabaseError(error, "readiness"),
        elapsedMs: now() - startedAt,
      };
    receipt = contextual(receipt);
    // The CLI still emits the failure receipt if the destination cannot be written.
    await within(save(path, receipt), "receipt").catch(() => {});
    failure = new DatabaseBudgetFailure(receipt);
  } finally {
    try {
      if (readiness) {
        try {
          await within(readiness.close(), "teardown");
        } catch {
          if (!failure) {
            receipt = contextual({ ...receipt, outcome: "teardown-error", stage: "teardown" });
            await within(save(path, receipt), "receipt").catch(() => {});
            failure = new DatabaseBudgetFailure(receipt);
          }
        }
      }
    } finally {
      for (const deadline of deadlines) deadline.dispose();
    }
  }
  if (failure) throw failure;
  return contextual(receipt);
}
