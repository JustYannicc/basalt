/**
 * Deletes every Boat machine of the route proof that still exists, then proves none is left. The
 * scratch workflow runs it before a deploy (a crashed earlier run may have left a stopped machine)
 * and again after the destroy, whatever the run's outcome. It prints counts only.
 */
import { boatClient } from "./boat.ts";

const key = process.env.BOAT_API_KEY;
if (!key) throw new Error("BOAT_API_KEY is not set");
const boat = boatClient({
  fetch: globalThis.fetch,
  token: () => key,
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});
const deleted = await boat.sweep();
const left = (await boat.labelled()).length;
console.log(JSON.stringify({ boatMachinesDeleted: deleted, boatMachinesLeft: left }));
if (left !== 0) process.exitCode = 1;
