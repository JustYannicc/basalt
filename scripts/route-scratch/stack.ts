import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Config, Effect, Layer } from "effect";
import { fileURLToPath } from "node:url";
import { poolImageContext } from "../../src/pool/fleet-deployment.ts";
import { euPlacement } from "../../src/pool/placement.ts";
import { BoatMachine, BoatMachineProvider } from "./boat-machine.ts";
import { setupScript } from "./machine/setup.ts";
import {
  cellName,
  echoPort,
  gatewayName,
  stages,
  workerName,
  type Stage as ScratchStage,
} from "./settings.ts";

const standin = fileURLToPath(new URL("./standin/", import.meta.url));
const exitNodeStage: ScratchStage = "test-route-scratch-2";

// The Boat provider reads its token when the stack starts, so only the exit-node stage loads it;
// the stand-in stage never sees a Boat credential.
const providers =
  process.env.ALCHEMY_STAGE === exitNodeStage
    ? Layer.mergeAll(Cloudflare.providers(), BoatMachineProvider())
    : Cloudflare.providers();

// This stack owns no DNS, production bindings, retained databases or shared app resources. Its
// state is local to the runner, and everything it names carries the stage's own prefix.
export default Alchemy.Stack(
  "basalt-route-scratch",
  { providers, state: Alchemy.localState() },
  Effect.gen(function* () {
    const stage = (yield* Stage) as ScratchStage;
    if (!stages.includes(stage))
      return yield* Effect.die(new Error("Only the route scratch stages are allowed"));
    const env = {
      PoolContainer: Cloudflare.DurableObject("ScratchController"),
      // Made fresh in the job for this run and never stored anywhere else.
      POOL_APP_SIGNING_KEY: yield* Config.Redacted("ROUTE_SCRATCH_SIGNING_KEY"),
    };
    const worker = (bindings: object) =>
      Cloudflare.Worker("Pool", {
        name: workerName(stage),
        main: fileURLToPath(new URL("./worker.ts", import.meta.url)),
        workersDev: true,
        compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
        env: { ...env, ...bindings },
      });
    if (stage !== exitNodeStage) {
      const gateway = Cloudflare.Container("RouteGateway", {
        name: gatewayName(stage),
        className: "RouteGateway",
        // The stand-in never dials out: its only CONNECT target is an echo it serves itself.
        context: standin,
        instanceType: "lite",
        maxInstances: 1,
        schedulingPolicy: "default",
        constraints: euPlacement,
        observability: { logs: { enabled: true } },
      });
      return yield* worker({ RouteGateway: gateway });
    }
    // The exit-node run: the test's own control server, exit node and echo on one Boat machine.
    const machine = yield* BoatMachine("Machine", {
      name: yield* Config.NonEmptyString("ROUTE_SCRATCH_MACHINE_NAME"),
      setupScript: setupScript({ echoPort }),
    });
    const gateway = Cloudflare.Container("RouteGateway", {
      name: gatewayName(stage),
      className: "RouteGateway",
      // P1's image plus the run's throwaway CA as its only trust root (gateway-image.ts).
      context: yield* Config.NonEmptyString("ROUTE_SCRATCH_GATEWAY_CONTEXT"),
      instanceType: "lite",
      maxInstances: 1,
      schedulingPolicy: "default",
      constraints: euPlacement,
      observability: { logs: { enabled: true } },
    });
    const cell = Cloudflare.Container("PoolCell", {
      name: cellName(stage),
      className: "PoolCell",
      // main's pool image, unchanged; the cell's object starts it with the scratch entrypoint.
      context: poolImageContext,
      instanceType: "lite",
      maxInstances: 1,
      schedulingPolicy: "default",
      constraints: euPlacement,
      // Nothing of the node's is logged: its errors would quote the machine's address.
      observability: { logs: { enabled: false } },
    });
    return yield* worker({
      RouteGateway: gateway,
      PoolCell: cell,
      // The address stays redacted: a secret binding, never a plain value or a built string.
      ROUTE_SCRATCH_CONTROL_HOST: machine.address,
      ROUTE_SCRATCH_ECHO_PORT: String(echoPort),
    });
  }),
);
