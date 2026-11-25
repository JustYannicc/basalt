import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Config, Effect, Redacted } from "effect";
import { boatClient, type BoatClient } from "./boat.ts";

export interface BoatMachineProps {
  /** `basalt-route-scratch-<run>`. */
  readonly name: string;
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

const run = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (error) => error as Error });

/** The token comes only from `BOAT_API_KEY`, which the scratch workflow's own environment holds. */
export const BoatMachineProvider = (client?: BoatClient) =>
  Provider.effect(
    BoatMachine,
    Effect.gen(function* () {
      // A missing key ends the deploy before any request; the error names the variable only.
      const key = client ? undefined : yield* Config.Redacted("BOAT_API_KEY").pipe(Effect.orDie);
      const boat =
        client ??
        boatClient({
          fetch: globalThis.fetch,
          token: () => (key ? Redacted.value(key) : ""),
          now: Date.now,
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        });
      return {
        list: () => Effect.succeed([]),
        read: ({ output }) =>
          output === undefined
            ? Effect.succeed(undefined)
            : run(() => boat.gone(output.sandboxId)).pipe(
                Effect.map((gone) => (gone ? undefined : output)),
              ),
        diff: ({ olds, news, output }) =>
          Effect.succeed(
            output !== undefined &&
              isResolved(news) &&
              (news.name !== olds.name || news.setupScript !== olds.setupScript)
              ? ({ action: "replace" } as const)
              : undefined,
          ),
        reconcile: ({ news, output }) =>
          Effect.gen(function* () {
            if (output !== undefined && !(yield* run(() => boat.gone(output.sandboxId))))
              return output;
            const machine = yield* run(() => boat.create(news));
            return { sandboxId: machine.sandboxId, address: Redacted.make(machine.address) };
          }),
        delete: ({ output }) => run(() => boat.remove(output.sandboxId)),
      };
    }),
  );
