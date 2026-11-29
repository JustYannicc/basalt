import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Config, Effect, Redacted } from "effect";
import { boatClient, BoatError, type BoatClient, type Machine } from "./boat.ts";
import { recordMachine } from "./machine-ids.ts";

export interface BoatMachineProps {
  /** `basalt-route-scratch-<run>-<attempt>`, unique per create. */
  readonly name: string;
  /** No secret: Boat, the plan and the state all keep it. */
  readonly setupScript: string;
}

export interface BoatMachine extends Resource<
  "Basalt.BoatMachine",
  BoatMachineProps,
  {
    readonly sandboxId: string;
    /** The machine's public IPv4, kept redacted so no plan or log prints it. */
    readonly address: Redacted.Redacted<string>;
  }
> {}

/** One Boat machine for the route proof. Created once per run; any change replaces it. */
export const BoatMachine = Resource<BoatMachine>("Basalt.BoatMachine");

// The thrown value is a BoatError, whose message holds codes only; nothing else is wrapped.
const run = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({
    try: work,
    catch: (error) => (error instanceof BoatError ? error : new BoatError("boat_request_failed")),
  });

const attributes = (machine: Machine) => ({
  sandboxId: machine.sandboxId,
  address: Redacted.make(machine.address),
});

/**
 * The provider's Boat client. Under the destroy step's mode it only lists, reads and deletes; in
 * any other it hands each new machine's id to the runner's file, so the destroy and the sweep can
 * look it up by id rather than trusting a label list alone.
 */
export const providerBoat = (
  config: { readonly token: string; readonly mode: string; readonly runnerTemp: string },
  fetch: typeof globalThis.fetch = globalThis.fetch,
) =>
  boatClient({
    fetch,
    token: () => config.token,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    destroyOnly: config.mode === "destroy",
    onCreated: (id, name) => recordMachine(config.runnerTemp, id, name),
  });

/** The token comes only from `BOAT_API_TOKEN`, a secret of the scratch workflow's own `route-scratch` environment. */
export const BoatMachineProvider = (client?: BoatClient) =>
  Provider.effect(
    BoatMachine,
    Effect.gen(function* () {
      // A missing key ends the deploy before any request; the error names the variable only. The
      // destroy step's stack only deletes: its client can't send what needs a running machine.
      const { key, mode, runnerTemp } = client
        ? { key: undefined, mode: "", runnerTemp: "" }
        : yield* Config.all({
            key: Config.Redacted("BOAT_API_TOKEN"),
            mode: Config.String("ROUTE_SCRATCH_MODE").pipe(Config.withDefault("")),
            runnerTemp: Config.String("RUNNER_TEMP").pipe(Config.withDefault("")),
          }).pipe(Effect.orDie);
      const boat =
        client ?? providerBoat({ token: key ? Redacted.value(key) : "", mode, runnerTemp });
      return {
        list: () => Effect.succeed([]),
        // A create that never recorded its id (a crash, a lost answer) is still found by its unique
        // name, so a destroy deletes it instead of dropping the row.
        read: ({ olds, output }) =>
          run(async () => {
            if (output === undefined) {
              const found = olds?.name ? await boat.findByName(olds.name) : undefined;
              return found && attributes(found);
            }
            const current = await boat.read(output.sandboxId);
            return current && attributes(current);
          }),
        diff: ({ olds, news, output }) =>
          Effect.succeed(
            output !== undefined &&
              isResolved(news) &&
              (news.name !== olds.name || news.setupScript !== olds.setupScript)
              ? ({ action: "replace" } as const)
              : undefined,
          ),
        // A machine that exists but no longer runs (its lifetime ended) fails the run; the
        // destroy that follows deletes it.
        reconcile: ({ news, output }) =>
          run(async () => {
            const current = output && (await boat.read(output.sandboxId));
            if (current === undefined) return attributes(await boat.create(news));
            if (
              current.state !== "ready" &&
              current.state !== "running" &&
              current.state !== "idle"
            )
              throw new BoatError("boat_machine_not_ready");
            return attributes(current);
          }),
        delete: ({ output }) => run(() => boat.remove(output.sandboxId)),
      };
    }),
  );
