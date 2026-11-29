import { Schema } from "effect";
import { probeBudgetMs } from "./availability.ts";
import { poolLifecycle, type PoolStatus } from "./lifecycle.ts";
import { policyHealthLeaseMs } from "./runtime-health.ts";
import { forcedStopGraceMs, runtimeStartupMs } from "./runtime-slots/forced-restart-timing.ts";
import {
  decodeRecoveryApproval,
  recoveryOperationId as operationId,
  RecoveryRefused,
  type RecoveryApproval,
  type AutomaticApproval,
} from "./recovery-approval.ts";
export {
  recoveryApprovalLifeMs,
  recoveryApprovalSkewMs,
  runtimeRecoveryPath,
  runtimeRecoveryPrefix,
  RecoveryRefused,
  type RecoveryApproval,
  type RecoveryDrift,
} from "./recovery-approval.ts";

/** Storage, the operations bridge and the stop's own `destroy()`, around the waits below. */
export const recoveryReplyMarginMs = 15_000;
/**
 * How long the legacy recovery workflow waits for a restart's reply. It is the sum of every wait on
 * that path, each at its limit; a health read's limit is its lease window, which ends it before its
 * own signal does:
 * - an automatic restart's check, whose view probe can run out its budget;
 * - the current boot's read;
 * - a warm already in flight, which the restart waits out first: every model request starts one;
 * - a stop whose container ignores SIGTERM for the whole grace;
 * - a start whose Home answers only at its last readiness read, started at the deadline;
 * - when Home never answers, the readiness loop's last retry wait before it gives up;
 * - the margin.
 * A wait added to the path belongs here; the recovery reply test walks the path at these limits.
 */
export const legacyRestartReplyMs =
  probeBudgetMs +
  policyHealthLeaseMs +
  policyHealthLeaseMs +
  forcedStopGraceMs +
  runtimeStartupMs +
  policyHealthLeaseMs +
  poolLifecycle.readinessRetryMs +
  recoveryReplyMarginMs;

export interface RecoveryReceipt {
  operationId: string;
  instanceId: string;
  imageHash: string;
  status: "started" | "ready" | "failed";
  startedAt: number;
  finishedAt?: number;
  bootId?: string;
  release?: string;
  previousBootId?: string;
  failure?: "restart-failed" | "boot-unchanged";
}
interface RecoveryStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: RecoveryReceipt): Promise<void>;
}
interface RecoveryRuntime {
  instanceId: string;
  imageHash: string;
  release?: string;
  running(): boolean;
  status(): Promise<PoolStatus>;
  restart(beforeStop?: () => Promise<void>): Promise<PoolStatus>;
}
interface AutomaticRecovery {
  check(approval: AutomaticApproval): Promise<void>;
  consume(approval: AutomaticApproval): Promise<void>;
  finish(operationId: string, status: "ready" | "failed"): Promise<void>;
}

/** A durable started receipt consumes the approval even if the object loses the restart result. */
export class RuntimeRecovery {
  private pending: Promise<unknown> = Promise.resolve();
  private runtime: RecoveryRuntime;
  private storage: RecoveryStorage;
  private now: () => number;
  private automatic?: AutomaticRecovery;
  constructor(
    runtime: RecoveryRuntime,
    storage: RecoveryStorage,
    now = Date.now,
    automatic?: AutomaticRecovery,
  ) {
    this.runtime = runtime;
    this.storage = storage;
    this.now = now;
    this.automatic = automatic;
  }

  async inspect(id?: string) {
    if (id !== undefined && !operationId.test(id)) throw new RecoveryRefused(400);
    const running = this.runtime.running();
    const health = running ? await this.runtime.status().catch(() => undefined) : undefined;
    const receipt =
      id === undefined ? undefined : await this.storage.get<RecoveryReceipt>(this.key(id));
    return {
      instanceId: this.runtime.instanceId,
      imageHash: this.runtime.imageHash,
      running,
      ...(this.runtime.release ? { release: this.runtime.release } : {}),
      ...(this.automatic ? { automaticSupported: true } : {}),
      ready: health !== undefined,
      ...(health ? { bootId: health.boot_id } : {}),
      ...(receipt ? { receipt } : {}),
    };
  }

  run(approval: RecoveryApproval): Promise<RecoveryReceipt> {
    const result = this.pending.then(async () => {
      if (
        approval.instanceId !== this.runtime.instanceId ||
        approval.imageHash !== this.runtime.imageHash
      ) {
        const drift = (["instanceId", "imageHash"] as const)
          .filter((property) => approval[property] !== this.runtime[property])
          .map((property) => ({
            property,
            expected: approval[property],
            observed: /^[a-f0-9]{16,64}$/.test(this.runtime[property])
              ? this.runtime[property]
              : "unavailable",
          }));
        throw new RecoveryRefused(409, approval.action !== "restart" ? drift : undefined);
      }
      const key = this.key(approval.operationId);
      const previous = await this.storage.get<RecoveryReceipt>(key);
      if (previous) {
        if (
          approval.action !== "restart" &&
          (previous.release !== approval.release || previous.previousBootId !== approval.bootId)
        )
          throw new RecoveryRefused(409);
        return previous;
      }
      if (approval.expiresAt <= this.now()) throw new RecoveryRefused(401);
      const started: RecoveryReceipt = {
        operationId: approval.operationId,
        instanceId: approval.instanceId,
        imageHash: approval.imageHash,
        status: "started",
        startedAt: this.now(),
        ...(approval.action !== "restart"
          ? { release: approval.release, previousBootId: approval.bootId }
          : {}),
      };
      let consumed = false;
      const begin = async () => {
        if (approval.expiresAt <= this.now()) throw new RecoveryRefused(401);
        if (approval.action === "restart-automatic") {
          if (!this.automatic) throw new RecoveryRefused(403);
          await this.automatic.check(approval);
        }
        if (approval.action !== "restart") {
          const health = await this.runtime.status().catch(() => undefined);
          const observed = {
            release: /^[a-f0-9]{40}$/.test(this.runtime.release ?? "")
              ? this.runtime.release!
              : "unavailable",
            bootId: operationId.test(health?.boot_id ?? "") ? health!.boot_id : "unavailable",
            instanceId: /^[a-f0-9]{64}$/.test(this.runtime.instanceId)
              ? this.runtime.instanceId
              : "unavailable",
            imageHash: /^[a-f0-9]{16,64}$/.test(this.runtime.imageHash)
              ? this.runtime.imageHash
              : "unavailable",
          };
          const drift = (["release", "instanceId", "imageHash", "bootId"] as const)
            .filter((property) => approval[property] !== observed[property])
            .map((property) => ({
              property,
              expected: approval[property],
              observed: observed[property],
            }));
          if (drift.length) throw new RecoveryRefused(409, drift);
        }
        if (approval.action === "restart-automatic") {
          await this.automatic!.consume(approval);
        }
        if (approval.expiresAt <= this.now()) throw new RecoveryRefused(401);
        await this.storage.put(key, started);
        consumed = true;
      };
      if (approval.action === "restart") await begin();
      let receipt: RecoveryReceipt;
      try {
        // The lifecycle runs this guard after any pending warm, directly before its stop.
        const status = await this.runtime.restart(
          approval.action !== "restart" ? begin : undefined,
        );
        if (!consumed) throw new RecoveryRefused(503);
        const unchanged = approval.action !== "restart" && status.boot_id === approval.bootId;
        receipt = {
          ...started,
          status: unchanged ? "failed" : "ready",
          finishedAt: this.now(),
          bootId: status.boot_id,
          ...(unchanged ? { failure: "boot-unchanged" as const } : {}),
        };
      } catch (error) {
        if (!consumed) throw error;
        receipt = {
          ...started,
          status: "failed",
          finishedAt: this.now(),
          failure: "restart-failed",
        };
      }
      await this.storage.put(key, receipt);
      if (approval.action === "restart-automatic")
        await this.automatic!.finish(
          approval.operationId,
          receipt.status === "ready" ? "ready" : "failed",
        );
      return receipt;
    });
    this.pending = result.catch(() => {});
    return result;
  }

  private key(id: string) {
    return `runtime-recovery-v1:${id}`;
  }
}

interface RecoveryService {
  inspectRuntimeRecovery(id?: string): Promise<Awaited<ReturnType<RuntimeRecovery["inspect"]>>>;
  recoverRuntime(approval: RecoveryApproval): Promise<RecoveryReceipt>;
}

/** Called only by the named private service entrypoint. The signer binds the exact restart target. */
export async function handleRuntimeRecovery(
  request: Request,
  service: RecoveryService,
  secret: string,
) {
  try {
    if (request.method === "GET") {
      const id = new URL(request.url).searchParams.get("operationId") ?? undefined;
      return Response.json(await service.inspectRuntimeRecovery(id), {
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (request.method !== "POST") throw new RecoveryRefused(405);
    const text = await request.text();
    if (text.length > 8_192) throw new RecoveryRefused(413);
    const body = Schema.decodeUnknownSync(Schema.Struct({ envelope: Schema.String }))(
      JSON.parse(text),
    );
    const approval = await decodeRecoveryApproval(secret, body.envelope);
    const receipt = await service.recoverRuntime(approval);
    return Response.json(receipt, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return Response.json(
      {
        error: "runtime_recovery_refused",
        ...(error instanceof RecoveryRefused && error.drift ? { drift: error.drift } : {}),
      },
      {
        status: error instanceof RecoveryRefused ? error.status : 503,
        headers: { "Cache-Control": "no-store" },
      },
    );
  }
}
