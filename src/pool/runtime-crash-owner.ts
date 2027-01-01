import { Schema } from "effect";
import { deploymentReadinessPrefix } from "./deployment-readiness.ts";
import { openEnvelope } from "./token.ts";
import {
  RuntimeCrashAuthorization,
  RuntimeCrashCommand,
  RuntimeCrashPreparation,
  RuntimeCrashRelease,
  crashAuditKey,
  currentCrashCommand,
  namesItsPool,
} from "./runtime-crash-contract.ts";
import {
  SlotRefused,
  sameControllerCode,
  type ControllerCode,
  type SlotIdentity,
} from "./runtime-slots/contract.ts";
import { runtimeInput } from "./runtime-slots/input.ts";
import type { ControllerState } from "./runtime-slots/runtime-state.ts";

const SignedCrash = Schema.Union([
  RuntimeCrashPreparation,
  RuntimeCrashAuthorization,
  RuntimeCrashRelease,
]);
/** A packet only the controller signs: a prepare, the fire after its capacity proof, a release. */
async function openCrash(secret: string, envelope: string) {
  const opened = await openEnvelope(secret, deploymentReadinessPrefix, envelope);
  return runtimeInput(() =>
    Schema.decodeUnknownSync(SignedCrash, { onExcessProperty: "error" })(opened),
  );
}

/** What every step checks of a command addressed here: its pool, its code, and this object. */
function addressedHere(ctx: ControllerState, code: ControllerCode, command: RuntimeCrashCommand) {
  currentCrashCommand(command);
  if (
    !namesItsPool(command) ||
    !sameControllerCode(command.controllerCode, code) ||
    command.identity.instanceId !== ctx.id.toString() ||
    !ctx.container?.running ||
    !ctx.container.signal
  )
    throw new SlotRefused("identity");
}

const isCommand = Schema.is(RuntimeCrashCommand);
/** The same kill under the same nonce: a lane's rerun under one GO signs it again at a new time. */
function sameKill(stored: unknown, command: RuntimeCrashCommand) {
  if (!isCommand(stored)) return false;
  const { at: _storedAt, expiresAt: _storedExpiry, ...kill } = stored;
  const { at: _at, expiresAt: _expiry, ...again } = command;
  return JSON.stringify(kill) === JSON.stringify(again);
}

function unprepared(command: RuntimeCrashCommand) {
  console.warn(
    "POOL_CRASH_REFUSED " +
      JSON.stringify({ target: command.kind ?? "primary", reason: "unprepared" }),
  );
  return new SlotRefused("uncertain");
}

/**
 * The target's own checks, before the controller proves a sibling's capacity: `check` reads this
 * runtime's health and its Home's role. They run again once the audit is armed, so a restart or a
 * Home elected master while it is written still refuses. The caller holds its queue from here
 * until the fire, so no container starts or stops between these checks and the signal.
 */
export async function prepareOwnedCrash(
  ctx: ControllerState,
  secret: string,
  code: ControllerCode,
  envelope: string,
  check: (identity: SlotIdentity) => Promise<unknown>,
) {
  const preparation = await openCrash(secret, envelope);
  if (!("prepare" in preparation)) throw new SlotRefused("identity");
  const command = currentCrashCommand(preparation.prepare);
  addressedHere(ctx, code, command);
  await check(command.identity);
  const key = crashAuditKey(command.nonce);
  const armed = { command, at: Date.now(), status: "armed" as const };
  await ctx.storage.transaction(async (transaction) => {
    const audit = await transaction.get<{ command: unknown; status: unknown }>(key);
    // Armed by an earlier prepare of this kill that no signal followed: the controller refused
    // after it and spent no nonce, since it records the nonce before it sends any fire.
    if (audit && (audit.status !== "armed" || !sameKill(audit.command, command)))
      throw new SlotRefused("selection");
    addressedHere(ctx, code, command);
    await transaction.put(key, armed);
  });
  // The runtime can restart, or its Home be elected, while audit persistence is pending.
  await check(command.identity);
  addressedHere(ctx, code, command);
  return { command, prepared: true as const, at: Date.now() };
}

/**
 * Audit persistence precedes the signal. An uncertain signal is never dispatched again. This runs
 * inside the controller's capacity proof: that this kill's prepare holds the queue (`latched`,
 * which claims the hold so the caller lets it go whatever happens here), the proof, the armed
 * audit, that the running container is still the prepared boot (`stillTheBoot`), and that it
 * runs. A release only lets the hold go.
 */
export async function fireOwnedCrash(
  ctx: ControllerState,
  secret: string,
  code: ControllerCode,
  envelope: string,
  latched: (command: RuntimeCrashCommand) => boolean,
  stillTheBoot: (identity: SlotIdentity) => Promise<unknown>,
) {
  const packet = await openCrash(secret, envelope);
  if ("prepare" in packet) throw new SlotRefused("identity");
  if ("release" in packet) return { released: latched(currentCrashCommand(packet.release)) };
  const authorization = packet;
  const command = currentCrashCommand(authorization.command);
  if (!latched(command)) throw unprepared(command);
  const valid = () => {
    addressedHere(ctx, code, command);
    const now = Date.now();
    if (
      command.identity.controllerId !== authorization.sibling.controllerId ||
      command.identity.instanceId === authorization.sibling.instanceId ||
      authorization.checkedAt > now ||
      authorization.expiresAt <= now ||
      authorization.expiresAt > authorization.checkedAt + 1_000 ||
      authorization.expiresAt > command.expiresAt
    )
      throw new SlotRefused("identity");
  };
  valid();
  const key = crashAuditKey(command.nonce);
  const armed = await ctx.storage.get<{ command: unknown; status: unknown }>(key);
  if (armed?.status !== "armed" || JSON.stringify(armed.command) !== JSON.stringify(command))
    throw new SlotRefused("selection");
  await stillTheBoot(command.identity);
  valid();
  // The hold may have ended during the reads above, and queued work run; nothing awaits from here.
  if (!latched(command)) throw unprepared(command);
  ctx.container!.signal!(9);
  const receipt = {
    ...armed,
    sibling: authorization.sibling,
    signalledAt: Date.now(),
    status: "signalled" as const,
  };
  await ctx.storage.put(key, receipt);
  return receipt;
}
