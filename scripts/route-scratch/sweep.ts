/**
 * Deletes every Boat machine of the route proof that still exists, then proves Boat holds none:
 * none under this test's label, and none of the machines this job created, looked up by id. The
 * scratch workflow runs it before a deploy, after the destroy whatever the run's outcome, and on a
 * daily schedule. It prints counts and fixed words only, never an id, and exits non-zero unless
 * nothing is left.
 */
import { BoatError, boatClient } from "./boat.ts";
import { recordedMachines } from "./machine-ids.ts";

/** What the read-back looked for, as its two fixed lines say: by id only when it has ids. */
export const sweepLookedFor = (byId: boolean) =>
  byId
    ? "Boat machines carrying this test's label, and each one this job created, by id"
    : "Boat machines carrying this test's label";

/** What the sweep needs of Boat. */
export interface SweepBoat {
  sweep(): Promise<number>;
  remaining(): Promise<number>;
  ownMachine(id: string): Promise<unknown>;
  remove(id: string): Promise<void>;
}

const codeOf = (error: unknown) =>
  error instanceof BoatError ? error.message : "unexpected_error";

/**
 * The label sweep, then every recorded id: a machine Boat still holds in any state, a stopped one
 * included, is deleted by id. Each part is tried whatever failed before it, and a failure prints
 * its code. "none" only when nothing failed, the label list is empty and every id reads not found.
 */
export async function sweepAndReadBack(
  boat: SweepBoat,
  ids: readonly string[],
  log: (line: string) => void,
) {
  const lookedFor = sweepLookedFor(ids.length > 0);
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
  let deleted = await attempt(() => boat.sweep(), 0);
  for (const id of ids)
    deleted += await attempt(async () => {
      if ((await boat.ownMachine(id)) === undefined) return 0;
      await boat.remove(id);
      return 1;
    }, 0);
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
export const sweepBoat = (token: string, fetch: typeof globalThis.fetch = globalThis.fetch) =>
  boatClient({
    fetch,
    token: () => token,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    destroyOnly: true,
  });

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
  const boat = sweepBoat(key);
  try {
    const clean = await sweepAndReadBack(
      boat,
      (await recordedMachines(process.env.RUNNER_TEMP)).map((machine) => machine.id),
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
