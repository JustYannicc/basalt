/**
 * The Boat machines this job created, by id and name, kept in a file on the runner so the destroy
 * and the sweep can look each one up by id instead of trusting a label list alone. An id never
 * prints; the runner, and the file with it, end with the job.
 */
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { machineIdShape } from "./boat.ts";

const nameShape = /^[a-z0-9-]{1,80}$/u;
const file = (runnerTemp: string) => join(runnerTemp, "route-scratch-boat-machines");

export interface RecordedMachine {
  readonly id: string;
  readonly name: string;
}

/**
 * Records a machine as soon as Boat accepts the create. Without a runner folder it can't be kept,
 * so it fails, and the create fails and deletes the machine with it.
 */
export async function recordMachine(runnerTemp: string | undefined, id: string, name: string) {
  if (!runnerTemp) throw new Error("route_scratch_runner_temp_missing");
  if (!machineIdShape.test(id) || !nameShape.test(name))
    throw new Error("route_scratch_machine_id_invalid");
  await appendFile(file(runnerTemp), `${id} ${name}\n`, { mode: 0o600 });
}

/** Every machine this job recorded, once each; none when nothing was recorded. */
export async function recordedMachines(runnerTemp: string | undefined): Promise<RecordedMachine[]> {
  if (!runnerTemp) return [];
  const text = await readFile(file(runnerTemp), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const seen = new Map<string, RecordedMachine>();
  for (const line of text.split("\n")) {
    const [id = "", name = "", ...rest] = line.split(" ");
    if (rest.length === 0 && machineIdShape.test(id) && nameShape.test(name) && !seen.has(id))
      seen.set(id, { id, name });
  }
  return [...seen.values()];
}
