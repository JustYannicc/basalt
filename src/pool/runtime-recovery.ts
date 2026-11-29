import { Schema } from "effect";
import { poolLifecycle, type PoolStatus } from "./lifecycle.ts";
import { policyHealthLeaseMs } from "./runtime-health.ts";
import { forcedStopGraceMs, runtimeStartupMs } from "./runtime-slots/forced-restart-timing.ts";
import {
  decodeRecoveryApproval,
  recoveryApprovalLifeMs,
  recoveryApprovalSkewMs,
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

/**
 * Counted, not enforced: the platform calls on the path that no code times. Those are the started
 * receipt, the stop mark, the ready revision, the final receipt and the automatic attempt, all
 * storage writes; the stop's `destroy()`; the start's inactivity timer; and the operations bridge.
 * Each normally takes milliseconds. If together they outlast it, the workflow reports the reply as
 * unconfirmed and exits red, while the restart itself still finishes and its receipt says how.
 */
export const recoveryReplyMarginMs = 15_000;
/**
 * How long the legacy recovery workflow waits for a restart's reply: one term per phase of the
 * path, each a limit the code enforces where it can.
 * - The approval's clock allowance and life, 65 s, bound everything before the stop: the automatic
 *   check, the boot read and any warm in flight. The decoder refuses an approval signed further
 *   ahead or living longer, and `begin` refuses an expired one as its last step before the stop.
 *   A warm in flight that outlasts the approval ends by its own startup deadline, after which the
 *   call is refused at once.
 * - The stop grace, 75 s: `stopGracefully` destroys the container when it runs out.
 * - The startup allowance, 180 s: the readiness loop starts no read past its deadline and gives up.
 * - The last readiness read, 1.5 s: started before the deadline, its lease timer aborts it.
 * - The readiness retry, 1 s: counted; a fixed timer between failed reads, so it cannot grow.
 * - The margin: counted, not enforced, for the untimed platform calls above.
 * A wait added to the path belongs here; the recovery reply test walks the path at these limits.
 */
export const legacyRestartReplyMs =
  recoveryApprovalSkewMs +
  recoveryApprovalLifeMs +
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
        // Before the automatic attempt is consumed, so a refusal here leaves nothing behind.
        if (approval.expiresAt <= this.now()) throw new RecoveryRefused(401);
        if (approval.action === "restart-automatic") {
          await this.automatic!.consume(approval);
        }
        await this.storage.put(key, started);
        consumed = true;
      };
      let receipt: RecoveryReceipt;
      try {
        // Every route's guard runs inside the lifecycle, after any warm in flight and directly
        // before its stop, so no stop runs on an approval that expired while it waited.
        const status = await this.runtime.restart(begin);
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
