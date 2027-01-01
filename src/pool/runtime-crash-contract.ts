import { Schema } from "effect";
import { ControllerCode, SlotIdentity, SlotRefused } from "./runtime-slots/contract.ts";
import { runtimeInput } from "./runtime-slots/input.ts";

const Name = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9-]{1,128}$/u));
const Time = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
/** A pool as the controller names the calls it admits under it. */
export const CrashPool = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/u));
export const RuntimeCrashCommand = Schema.Struct({
  controllerCode: ControllerCode,
  action: Schema.Literal("runtime-crash"),
  identity: SlotIdentity,
  nonce: Name,
  operator: Name,
  at: Time,
  expiresAt: Time,
  // Absent means the selected primary, so packets signed before cells existed keep their meaning.
  kind: Schema.optional(Schema.Literal("cell")),
  // A cell packet only: the test's own pool, the one pool whose calls the kill may cut.
  onlyPool: Schema.optional(CrashPool),
});
export type RuntimeCrashCommand = typeof RuntimeCrashCommand.Type;
/** A cell packet says so. Every other packet names the selected primary. */
export const targetsCell = (command: RuntimeCrashCommand) => command.kind === "cell";

/**
 * A cell packet names the one pool whose calls its kill may cut, and a primary packet names none.
 * The controller refuses any other packet before it reads anything. Signers check their packets
 * with `currentCrashCommand` alone, so a signer that names no pool still signs; its cell packet is
 * refused here, never read as allowing any pool.
 */
export const namesItsPool = (command: RuntimeCrashCommand) =>
  targetsCell(command) === (command.onlyPool !== undefined);

/**
 * A cell kill refused because a call from a pool other than the packet's, or one whose pool the
 * controller can't name, is in flight on the cell. Nothing was signalled.
 */
export class CrashPoolRefused extends SlotRefused {
  readonly otherPools: number;
  readonly unnamed: number;
  constructor(otherPools: number, unnamed: number) {
    super("selection");
    this.otherPools = otherPools;
    this.unnamed = unnamed;
  }
}
export const RuntimeCrashInspectCommand = Schema.Struct({
  controllerCode: ControllerCode,
  action: Schema.Literal("runtime-crash-inspect"),
  identity: SlotIdentity,
  nonce: Name,
  at: Time,
  expiresAt: Time,
});

// The controller signs this only after checking spare serving capacity. It is not an operator action.
export const RuntimeCrashAuthorization = Schema.Struct({
  command: RuntimeCrashCommand,
  sibling: SlotIdentity,
  checkedAt: Time,
  expiresAt: Time,
});
export type RuntimeCrashAuthorization = typeof RuntimeCrashAuthorization.Type;
/**
 * The controller asks the target to prepare a kill before it proves a sibling's capacity, because
 * the target's own reads take longer at peak than that proof may live. Its own field, so neither
 * packet can be read as the other.
 */
export const RuntimeCrashPreparation = Schema.Struct({ prepare: RuntimeCrashCommand });
/** The controller refused after the prepare: the target lets its queue go now. Never signals. */
export const RuntimeCrashRelease = Schema.Struct({ release: RuntimeCrashCommand });
/**
 * How long a prepared target holds its queue for the fire. Past it nothing is signalled and the
 * audit stays armed.
 */
export const crashLatchMs = 2_000;
/** The target's answer to a prepare: `at` is when its hold began, on its own clock. */
export const isCrashPrepared = Schema.is(
  Schema.Struct({ prepared: Schema.Literal(true), at: Time }),
);
/** The controller's proof ends this long before the hold may: room for the two clocks to differ. */
export const crashHoldMarginMs = 500;
export const crashNonceKey = (nonce: string) => `runtime-crash:command:${nonce}`;
export const crashAuditKey = (nonce: string) => `runtime-crash:audit:${nonce}`;

export function currentCrashCommand(value: unknown, now = Date.now()) {
  const command = runtimeInput(() =>
    Schema.decodeUnknownSync(RuntimeCrashCommand, { onExcessProperty: "error" })(value),
  );
  if (
    command.at > now ||
    command.expiresAt <= now ||
    command.expiresAt <= command.at ||
    command.expiresAt > command.at + 30_000
  )
    throw new SlotRefused("identity");
  return command;
}
