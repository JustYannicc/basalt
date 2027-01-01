/**
 * Deletes every Boat machine of the route proof that still exists, then proves Boat holds none:
 * none under this test's label, and none of the machines this job created, looked up by id. The
 * scratch workflow runs it before a deploy, after the destroy whatever the run's outcome, and on a
 * daily schedule. It prints counts and fixed words only, never an id, and exits non-zero unless
 * nothing is left.
 */
import { BoatError, boatClient, boatTimings, deleteRoomMs } from "./boat.ts";
import { recordedMachines } from "./machine-ids.ts";
import { exitRunLimits, stepStartAllowanceMs } from "./settings.ts";

/** What the read-back looked for, as its two fixed lines say: by id only when it has ids. */
export const sweepLookedFor = (byId: boolean) =>
  byId
    ? "Boat machines carrying this test's label, and each one this job created, by id"
    : "Boat machines carrying this test's label";

/** What the sweep needs of Boat. */
export interface SweepBoat {
  sweep(options?: { readonly deleteBy?: number }): Promise<number>;
  remaining(): Promise<number>;
  ownMachine(id: string): Promise<unknown>;
  remove(id: string): Promise<void>;
}

const codeOf = (error: unknown) =>
  error instanceof BoatError ? error.message : "unexpected_error";

/**
 * Every recorded id, then the label sweep: a machine Boat still holds in any state, a stopped one
 * included, is deleted by id. Each part is tried whatever failed before it, and a failure prints
 * its code. "none" only when nothing failed, the label list is empty and every id reads not found.
 */
export async function sweepAndReadBack(
  boat: SweepBoat,
  ids: readonly string[],
  log: (line: string) => void,
  budget?: { readonly now: () => number; readonly endAt: number },
) {
  const lookedFor = sweepLookedFor(ids.length > 0);
  // The read-back at the end has a list and a read per id; a delete starts only with room for it
  // and the read-back after it. One it can't start leaves the sweep red, for the next one to finish.
  const deleteBy =
    budget === undefined ? undefined : budget.endAt - (1 + ids.length) * boatTimings.requestMs;
  const room = (extra: number) =>
    budget === undefined || deleteBy === undefined || budget.now() + extra <= deleteBy;
  let failed = false;
  const attempt = async <A>(work: () => Promise<A>, otherwise: A) => {
    try {
      return await work();
    } catch (error) {
      failed = true;
      log(JSON.stringify({ boatSweep: "failed", reason: codeOf(error) }));
      return otherwise;
    }
  };
  // This job's own machines first, by id, then whatever else the label list holds.
  let deleted = 0;
  for (const id of ids)
    deleted += await attempt(async () => {
      // Room for the read, and for the label list that comes after this job's own machines.
      if (!room(2 * boatTimings.requestMs)) throw new BoatError("boat_sweep_incomplete");
      if ((await boat.ownMachine(id)) === undefined) return 0;
      if (!room(deleteRoomMs + boatTimings.requestMs)) throw new BoatError("boat_sweep_incomplete");
      await boat.remove(id);
      return 1;
    }, 0);
  deleted += await attempt(() => boat.sweep(deleteBy === undefined ? {} : { deleteBy }), 0);
  log(JSON.stringify({ boatSweep: "deleted", lookedFor, machines: deleted }));
  let left = (await attempt(() => boat.remaining(), 1)) !== 0;
  for (const id of ids)
    if (await attempt(async () => (await boat.ownMachine(id)) !== undefined, true)) left = true;
  log(
    JSON.stringify({
      boatSweep: "read back",
      lookedFor,
      left: left || failed ? "one or more" : "none",
    }),
  );
  return !left && !failed;
}

/** The sweep's Boat client: it lists, reads and deletes only, whatever state its machines are in. */
export const sweepBoat = (
  token: string,
  fetch: typeof globalThis.fetch = globalThis.fetch,
  clock: { readonly now: () => number; readonly sleep: (ms: number) => Promise<void> } = {
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  },
) =>
  boatClient({
    fetch,
    token: () => token,
    now: clock.now,
    sleep: clock.sleep,
    destroyOnly: true,
  });

/**
 * The sweep step as the workflow runs it: every machine this job recorded, by id, and the label
 * list, inside the step's own limit less its start.
 */
export async function sweepStep(
  boat: SweepBoat,
  runnerTemp: string | undefined,
  log: (line: string) => void,
  now: () => number = Date.now,
) {
  const endAt = now() + exitRunLimits.sweep * 60_000 - stepStartAllowanceMs;
  const ids = (await recordedMachines(runnerTemp)).map((machine) => machine.id);
  return sweepAndReadBack(boat, ids, log, { now, endAt });
}

if (import.meta.main) {
  const key = process.env.BOAT_API_TOKEN;
  // The token is deleted after the last run; a daily sweep then has nothing it could reach.
  if (!key && process.env.GITHUB_EVENT_NAME === "schedule") {
    console.log(JSON.stringify({ boatSweep: "skipped", reason: "no token" }));
    process.exit(0);
  }
  if (!key) {
    console.error(JSON.stringify({ boatSweep: "refused", reason: "BOAT_API_TOKEN is not set" }));
    process.exit(1);
  }
  try {
    const clean = await sweepStep(sweepBoat(key), process.env.RUNNER_TEMP, (line) =>
      console.log(line),
    );
    if (!clean) process.exitCode = 1;
  } catch (error) {
    // A BoatError's message holds codes only; anything else is reported by name alone.
    const reason = error instanceof BoatError ? error.message : "unexpected_error";
    console.error(JSON.stringify({ boatSweep: "failed", reason }));
    process.exitCode = 1;
  }
}
