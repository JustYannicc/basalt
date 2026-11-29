/**
 * The ids of the Boat machines this job created, kept in a file on the runner so the destroy and
 * the sweep can look each one up by id instead of trusting a label list alone. An id never prints;
 * the runner, and the file with it, end with the job.
 */
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { machineIdShape as idShape } from "./boat.ts";
const file = (runnerTemp: string) => join(runnerTemp, "route-scratch-boat-machines");

/**
 * Records an id as soon as Boat accepts the create. Without a runner folder it can't be kept, so
 * it fails, and the create fails and deletes the machine with it.
 */
export async function recordMachine(runnerTemp: string | undefined, id: string) {
  if (!runnerTemp) throw new Error("route_scratch_runner_temp_missing");
  if (!idShape.test(id)) throw new Error("route_scratch_machine_id_invalid");
  await appendFile(file(runnerTemp), `${id}\n`, { mode: 0o600 });
}

/** Every id this job recorded, once each; none when nothing was recorded. */
export async function recordedMachines(runnerTemp: string | undefined): Promise<string[]> {
  if (!runnerTemp) return [];
  const text = await readFile(file(runnerTemp), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return [...new Set(text.split("\n").filter((line) => idShape.test(line)))];
}
