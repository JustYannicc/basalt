import { Schema } from "effect";
import { deploymentReadinessPrefix } from "./deployment-readiness.ts";
import { signEnvelope } from "./token.ts";
import {
  CrashPoolRefused,
  crashHoldMarginMs,
  crashLatchMs,
  crashNonceKey,
  currentCrashCommand,
  isCrashPrepared,
  namesItsPool,
  targetsCell,
  type RuntimeCrashCommand,
} from "./runtime-crash-contract.ts";
import {
  SlotRefused,
  SlotSelection,
  sameIdentity,
  SlotIdentity,
  type SlotTarget,
} from "./runtime-slots/contract.ts";
import type { RuntimeHandoff } from "./runtime-slots/integration.ts";
import { slotSelectionKey, type TransactionStorage } from "./runtime-slots/storage.ts";
import type { RuntimeFleetState } from "./runtime-fleet/state.ts";
import type { RuntimeFleetConfiguration } from "./runtime-fleet/configuration.ts";
import { BoundSlotDriver, type RuntimeStub } from "./runtime-slots/transport.ts";

interface Dependencies {
  storage: TransactionStorage;
  secret: string;
  handoff: RuntimeHandoff;
  state: RuntimeFleetState;
  configuration: RuntimeFleetConfiguration;
  endpoint(identity: SlotTarget): RuntimeStub;
  /** The pool of each call in flight on a cell ("" for none), or undefined when unreadable. */
  inFlight(identity: SlotIdentity): readonly string[] | undefined;
}

/**
 * A cell kill may cut only the calls of the packet's own pool. Calls the ledger counts beyond those
 * the controller can name (a reservation not yet forwarded, a count a lost release left) have no
 * known pool, so they refuse it as another pool's would.
 */
function assertOnlyPool(
  pool: string | undefined,
  counted: number,
  inFlight: readonly string[] | undefined,
) {
  const named = inFlight ?? [];
  const otherPools = named.filter((value) => value !== "" && value !== pool).length;
  const unnamed =
    named.filter((value) => value === "").length + Math.max(0, counted - named.length);
  if (pool !== undefined && inFlight !== undefined && otherPools === 0 && unnamed === 0) return;
  console.warn(
    "POOL_CRASH_REFUSED " +
      JSON.stringify({
        target: "cell",
        reason: "other_pool_in_flight",
        otherPools,
        unnamed,
        readable: inFlight !== undefined,
      }),
  );
  throw new CrashPoolRefused(otherPools, unnamed);
}

/**
 * Fault injection targets the selected primary, or one ready fleet cell that is not the primary.
 * Every other serving runtime stays outside its authority.
 */
export class RuntimeCrash {
  private deps: Dependencies;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(deps: Dependencies) {
    this.deps = deps;
  }
  async inspect(identity: SlotIdentity, nonce: string) {
    return {
      submission: (await this.deps.storage.get(crashNonceKey(nonce))) ?? null,
      target: await this.deps.handoff.inspectCrash(identity, nonce),
    };
  }
  crash(value: RuntimeCrashCommand) {
    const pending = this.queue.then(() => this.apply(value));
    this.queue = pending.catch(() => {});
    return pending;
  }
  private async apply(value: RuntimeCrashCommand) {
    const command = currentCrashCommand(value);
    if (!namesItsPool(command)) throw new SlotRefused("identity");
    const { handoff, storage, state, configuration } = this.deps;
    if (await storage.get(crashNonceKey(command.nonce))) throw new SlotRefused("selection");
    const snapshot = await handoff.storage.inspect();
    const selection = snapshot.selection;
    const cell = targetsCell(command);
    if (
      !selection ||
      selection.candidate ||
      selection.draining ||
      selection.active.fenced ||
      selection.active.retirement
    )
      throw new SlotRefused("identity");
    const namesPrimary = sameIdentity(selection.active.identity, command.identity);
    // A cell packet must not name the primary, and a primary packet must name nothing else.
    if (cell ? namesPrimary : !namesPrimary) throw new SlotRefused("identity");
    const permission = await configuration.inspect();
    if (!permission?.enabled) throw new SlotRefused("selection");
    configuration.assertBindings(permission.configuration, false);
    if (cell) {
      const row = (await state.inspect()).find((value) =>
        sameIdentity(value.identity, command.identity),
      );
      if (!row) throw new SlotRefused("identity");
      if (row.phase !== "ready")
        throw new SlotRefused(row.phase === "draining" ? "draining" : "unhealthy");
      // Read again in the decision below. Here it only spares the target a prepare.
      assertOnlyPool(command.onlyPool, row.active, this.deps.inFlight(command.identity));
    } else await handoff.activeHealth();
    const { targetActive } = permission.configuration;
    // Also taken again below: a kill refused for capacity never holds its target.
    await this.capacity(command, cell, targetActive);
    const sign = (value: unknown) =>
      signEnvelope(this.deps.secret, deploymentReadinessPrefix, value);
    // The target's own checks first: its health and Home reads take longer at peak than a
    // capacity proof may live. Passed, they hold its queue for the fire.
    const fire = await handoff
      .prepareCrash(command.identity, await sign({ prepare: command }))
      .then((answer: unknown) => {
        // The hold began when the target answered, and never after this answer arrived.
        const began = isCrashPrepared(answer) ? Math.min(answer.at, Date.now()) : Date.now();
        return this.decide(
          command,
          cell,
          selection,
          permission,
          began + crashLatchMs - crashHoldMarginMs,
        );
      })
      .catch(async (error: unknown) => {
        // Refused after the prepare, no nonce spent: the target's queue goes now, not at its bound.
        await handoff.crash(command.identity, await sign({ release: command })).catch(() => {});
        throw error;
      });
    const receipt = await handoff.crash(command.identity, fire.envelope);
    await storage.put(crashNonceKey(command.nonce), {
      ...fire.submitted,
      status: "returned",
      receipt,
    });
    return receipt;
  }
  /** The proof, signed, and the decision that records this nonce before any fire is sent. */
  private async decide(
    command: RuntimeCrashCommand,
    cell: boolean,
    selection: SlotSelection,
    permission: NonNullable<Awaited<ReturnType<RuntimeFleetConfiguration["inspect"]>>>,
    holdEndsAt: number,
  ) {
    const { storage, state, configuration } = this.deps;
    const { targetActive } = permission.configuration;
    const { sibling, capacityExpiresAt } = await this.capacity(
      command,
      cell,
      targetActive,
      holdEndsAt,
    );
    const checkedAt = Date.now();
    const envelope = await signEnvelope(this.deps.secret, deploymentReadinessPrefix, {
      command,
      sibling,
      checkedAt,
      expiresAt: capacityExpiresAt,
    });
    const submitted = { command, sibling, at: Date.now(), status: "submitted" as const };
    await storage.transaction(async (transaction) => {
      currentCrashCommand(command);
      const current = await configuration.inspect(undefined, transaction);
      const live = await state.inspect(transaction);
      const primary = await transaction.get<unknown>(slotSelectionKey);
      const target = live.find(
        (row) => row.phase === "ready" && sameIdentity(row.identity, command.identity),
      );
      if (
        (await transaction.get(crashNonceKey(command.nonce))) ||
        JSON.stringify(Schema.decodeUnknownSync(SlotSelection)(primary)) !==
          JSON.stringify(selection) ||
        current?.digest !== permission.digest ||
        !current.enabled ||
        (cell && !target) ||
        // An unchanged selection, checked above, is what keeps a primary sibling valid.
        (!sameIdentity(selection.active.identity, sibling) &&
          !live.some(
            (row) =>
              row.phase === "ready" &&
              sameIdentity(row.identity, sibling) &&
              row.active < current.configuration.targetActive,
          )) ||
        capacityExpiresAt <= Date.now()
      )
        throw new SlotRefused("selection");
      // Read in this decision, beside the ledger count it is checked against. The prepared cell
      // admits no call until the fire: one placed on it now waits, finds the container stopped and
      // is placed again unsent. Only calls admitted before the prepare are cut, and this counts them.
      if (cell)
        assertOnlyPool(command.onlyPool, target!.active, this.deps.inFlight(command.identity));
      await transaction.put(crashNonceKey(command.nonce), submitted);
    });
    return { envelope, submitted };
  }
  /**
   * A sibling that can take the target's calls, proven by its own lease: a ready cell below the
   * target, or for a cell the primary. The proof lives at most 1 s from before its read, and ends
   * a margin before the target's hold (`holdEndsAt`), so a fire the target still finds valid
   * still finds its queue held, as long as the two clocks differ by less than the margin.
   */
  private async capacity(
    command: RuntimeCrashCommand,
    cell: boolean,
    targetActive: number,
    holdEndsAt = Number.POSITIVE_INFINITY,
  ) {
    const { handoff, state } = this.deps;
    const driver = new BoundSlotDriver((identity) => this.deps.endpoint(identity));
    const candidates = (await state.inspect()).filter(
      (row) =>
        row.phase === "ready" &&
        row.identity &&
        row.active < targetActive &&
        row.target.instanceId !== command.identity.instanceId,
    );
    for (const row of candidates) {
      const started = Date.now();
      try {
        const health = Schema.decodeUnknownSync(
          Schema.Struct({
            identity: Schema.NullOr(SlotIdentity),
            ready: Schema.Boolean,
            leaseMs: Schema.Number.check(
              Schema.isInt(),
              Schema.isBetween({ minimum: 0, maximum: 1_500 }),
            ),
          }),
        )(await driver.inspectCrash(row.identity!, command.nonce));
        if (!health.ready || !sameIdentity(health.identity ?? undefined, row.identity!)) continue;
        const capacityExpiresAt = Math.min(
          started + 1_000,
          started + health.leaseMs,
          command.expiresAt,
          holdEndsAt,
        );
        if (capacityExpiresAt > Date.now()) return { sibling: row.identity!, capacityExpiresAt };
      } catch (error) {
        if (!(error instanceof SlotRefused)) throw error;
      }
    }
    if (cell) {
      // The primary has no request cap, so it absorbs a cell's traffic whenever it serves.
      const started = Date.now();
      try {
        const health = await handoff.activeHealth();
        const capacityExpiresAt = Math.min(
          started + 1_000,
          started + health.leaseMs,
          command.expiresAt,
          holdEndsAt,
        );
        if (capacityExpiresAt > Date.now()) return { sibling: health.identity, capacityExpiresAt };
      } catch (error) {
        if (!(error instanceof SlotRefused)) throw error;
      }
    }
    throw new SlotRefused("unhealthy");
  }
}
