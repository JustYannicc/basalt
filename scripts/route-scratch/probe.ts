/**
 * The exit-node run's first step after the opening sweep: one throwaway machine proves Boat's real
 * API matches what the run assumes before anything costly is deployed. It creates, reads, runs one
 * command, deletes and reads back a 404, and checks that the sweep's list sees the machine while it
 * exists and no longer once it is gone. Any difference stops the run here; the final sweep still
 * deletes whatever is left. It prints the step names and codes only.
 */
import { BoatError, boatClient, networkPolicyRefusals, type BoatClient } from "./boat.ts";
import { recordMachine } from "./machine-ids.ts";
import { machineName } from "./settings.ts";

/**
 * The policy Boat reports for the machine must be open both ways, whether the run's key set it
 * (`source: sandbox`) or it is what the machine gets anyway: the gateway's containers reach the
 * machine from no known address.
 */
export const openPolicy = (network: unknown) => {
  const policy = network as
    | { mode?: unknown; inbound?: unknown; status?: unknown }
    | null
    | undefined;
  // Boat's docs say what `inbound` "open" means, and that status "none" means both sides are open;
  // they don't say what a missing `inbound` means, so only status "none" vouches for it.
  return (
    policy?.mode === "open" &&
    (policy.inbound === "open" || (policy.inbound === undefined && policy.status === "none"))
  );
};

/** What the probe needs of Boat, so a test drives it with no cast. */
export type ProbeBoat = Pick<
  BoatClient,
  "create" | "networkPolicy" | "findByName" | "exec" | "remove"
>;

export async function probe(boat: ProbeBoat, name: string, log: (line: string) => void) {
  const step = async <A>(label: string, work: () => Promise<A>) => {
    try {
      const value = await work();
      log(JSON.stringify({ boatProbe: label, passed: true }));
      return value;
    } catch (error) {
      log(JSON.stringify({ boatProbe: label, passed: false }));
      throw error;
    }
  };
  const machine = await step(
    "create with the run's own network policy, and wait for an address",
    async () => {
      try {
        return await boat.create({ name, setupScript: "true\n", ttlSeconds: 600 });
      } catch (error) {
        // The key may not set the policy (and the account's default differs), or no host can
        // enforce it: the run stops here, before anything is deployed.
        if (
          error instanceof BoatError &&
          error.boatCode &&
          networkPolicyRefusals.has(error.boatCode)
        )
          throw new BoatError("boat_network_policy_refused", error.status, error.boatCode);
        throw error;
      }
    },
  );
  try {
    await step("the machine takes calls from anywhere, as the gateway needs", async () => {
      if (!openPolicy(await boat.networkPolicy(machine.sandboxId)))
        throw new BoatError("boat_network_policy_unexpected");
    });
    await step("the sweep's list sees the machine with its label", async () => {
      if (!(await boat.findByName(name))) throw new BoatError("boat_response_invalid");
    });
    await step("one command runs over the command API", async () => {
      const ran = await boat.exec(machine.sandboxId, "echo route-scratch-probe", {
        timeoutSeconds: 60,
      });
      if (ran.exitCode !== 0 || ran.stdout.trim() !== "route-scratch-probe")
        throw new BoatError("boat_response_invalid");
    });
  } finally {
    await step("delete, then read back a 404", () => boat.remove(machine.sandboxId));
  }
  await step("the list no longer returns the deleted machine", async () => {
    if (await boat.findByName(name)) throw new BoatError("boat_response_invalid");
  });
}

/** The probe's Boat client: a probe machine whose delete failed is found by id by the final sweep. */
export const probeBoat = (
  token: string,
  runnerTemp: string | undefined,
  fetch: typeof globalThis.fetch = globalThis.fetch,
) =>
  boatClient({
    fetch,
    token: () => token,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onCreated: (id, name) => recordMachine(runnerTemp, id, name),
  });

if (import.meta.main) {
  const key = process.env.BOAT_API_TOKEN;
  try {
    if (!key) throw new BoatError("boat_props_refused");
    const name = `${machineName(process.env.GITHUB_RUN_ID, process.env.GITHUB_RUN_ATTEMPT)}-probe`;
    await probe(probeBoat(key, process.env.RUNNER_TEMP), name, (line) => console.log(line));
  } catch (error) {
    // A BoatError's message holds codes only; anything else is reported by name alone.
    const reason = error instanceof BoatError ? error.message : "unexpected_error";
    console.error(JSON.stringify({ boatProbe: "failed", reason }));
    process.exitCode = 1;
  }
}
