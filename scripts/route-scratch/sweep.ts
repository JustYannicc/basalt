/**
 * Deletes every Boat machine of the route proof that still exists, then proves Boat holds none:
 * none under this test's label, and none of the machines this job created, looked up by id. The
 * scratch workflow runs it before a deploy, after the destroy whatever the run's outcome, and on a
 * daily schedule. It prints counts and fixed words only, never an id, and exits non-zero unless
 * nothing is left.
 */
import { BoatError, boatClient } from "./boat.ts";
import { recordedMachines } from "./machine-ids.ts";

/** What the read-back looked for, as its two fixed lines say. */
export const sweepLookedFor =
  "Boat machines carrying this test's label, and each one this job created, by id";

/**
 * The label sweep, then every recorded id: a machine Boat still holds in any state, a stopped one
 * included, is deleted by id. "none" only when the label list is empty and every id reads not found.
 */
/** What the sweep needs of Boat: whether a machine is held is all it reads. */
export interface SweepBoat {
  sweep(): Promise<number>;
  remaining(): Promise<number>;
  read(id: string): Promise<unknown>;
  remove(id: string): Promise<void>;
}

export async function sweepAndReadBack(
  boat: SweepBoat,
  ids: readonly string[],
  log: (line: string) => void,
) {
  let deleted = await boat.sweep();
  for (const id of ids)
    if ((await boat.read(id)) !== undefined) {
      await boat.remove(id);
      deleted += 1;
    }
  log(JSON.stringify({ boatSweep: "deleted", lookedFor: sweepLookedFor, machines: deleted }));
  let left = (await boat.remaining()) !== 0;
  for (const id of ids) if ((await boat.read(id)) !== undefined) left = true;
  log(
    JSON.stringify({
      boatSweep: "read back",
      lookedFor: sweepLookedFor,
      left: left ? "one or more" : "none",
    }),
  );
  return !left;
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
  const boat = boatClient({
    fetch: globalThis.fetch,
    token: () => key,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    // A sweep lists, reads and deletes only, whatever state its machines are in.
    destroyOnly: true,
  });
  try {
    const clean = await sweepAndReadBack(
      boat,
      await recordedMachines(process.env.RUNNER_TEMP),
      (line) => console.log(line),
    );
    if (!clean) process.exitCode = 1;
  } catch (error) {
    // A BoatError's message holds codes only; anything else is reported by name alone.
    const reason = error instanceof BoatError ? error.message : "unexpected_error";
    console.error(JSON.stringify({ boatSweep: "failed", reason }));
    process.exitCode = 1;
  }
}
