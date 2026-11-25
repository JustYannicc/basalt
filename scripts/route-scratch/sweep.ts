/**
 * Deletes every Boat machine of the route proof that still exists, then proves Boat returns none
 * under this test's label. The scratch workflow runs it before a deploy, after the destroy whatever
 * the run's outcome, and on a daily schedule. It prints counts only and exits non-zero unless
 * nothing is left.
 */
import { BoatError, boatClient } from "./boat.ts";

const key = process.env.BOAT_API_TOKEN;
if (!key) {
  console.error(JSON.stringify({ boatSweep: "refused", reason: "BOAT_API_TOKEN is not set" }));
  process.exit(1);
}
const boat = boatClient({
  fetch: globalThis.fetch,
  token: () => key,
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});
try {
  const deleted = await boat.sweep();
  const left = await boat.remaining();
  console.log(JSON.stringify({ boatMachinesDeleted: deleted, boatMachinesLeft: left }));
  if (left !== 0) process.exitCode = 1;
} catch (error) {
  // A BoatError's message holds codes only; anything else is reported by name alone.
  const reason = error instanceof BoatError ? error.message : "unexpected_error";
  console.error(JSON.stringify({ boatSweep: "failed", reason }));
  process.exitCode = 1;
}
