import { join } from "node:path";
import { signPoolToken } from "../../src/pool/token.ts";
import { PoolAcceptanceClient } from "../pool-acceptance/client.ts";
import {
  acceptanceCredential,
  AcceptanceDeviceRefused,
  acceptanceSigningKey,
} from "../release/acceptance-device.ts";
import {
  acceptanceIdentity,
  acceptanceTestDevice,
  isAcceptanceIdentity,
  testDeviceSecret,
} from "../release/acceptance-test-device-secret.ts";
import { checkoutControllerCode } from "./controller.ts";
import type { DispatchDependencies, DispatchInput, FleetAcceptance } from "./dispatch.ts";
import { FleetLaneRefused, refuse } from "./errors.ts";

// Account and Worker are never inputs: the account is a secret and the Worker is found by its tags.

export const dispatchInput = (env: NodeJS.ProcessEnv): DispatchInput => ({
  mode: env.POOL_FLEET_MODE ?? "",
  go: env.POOL_FLEET_GO ?? "",
  active: env.POOL_FLEET_ACTIVE || undefined,
  key: env.POOL_FLEET_KEY || undefined,
  targetActive: env.POOL_FLEET_TARGET_ACTIVE || undefined,
  ref: env.GITHUB_REF ?? "",
  event: env.GITHUB_EVENT_NAME ?? "",
});

const missing = (why: string, fix: string) => refuse("acceptance-credentials-missing", why, fix);

/**
 * The lane's model calls sign for one registered device, chosen by the run's `device` input: the
 * release's own (`release`, the default) or the test pool's (`test`). Each is read from its own
 * secret only; an unset one is refused, never replaced by the other. The test pool is exactly the
 * pool the test device's secret names. Only when that device's user, owner and organization are
 * all the acceptance identity does the lane also hold an owner token, to read the pool's accounts
 * and usage, and carry that pool as the only one a crash may cut; otherwise, and always with the
 * release's device, it proves usage by the device's own read alone, mints nothing and names no pool.
 */
/** The pool's own rule for a model name (src/pool/provider-accounts/definitions.ts). */
const modelName = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/u;

/** The owner token outlives the lane's job, whose timeout is 30 minutes, and nothing after it. */
export const ownerTokenLifetimeSeconds = 35 * 60;

export async function acceptanceFromEnvironment(
  env: NodeJS.ProcessEnv,
  mint: typeof signPoolToken = signPoolToken,
  now: () => number = Date.now,
): Promise<FleetAcceptance | FleetLaneRefused> {
  const choice = env.POOL_FLEET_DEVICE?.trim() || "release";
  if (choice !== "release" && choice !== "test")
    return refuse(
      "acceptance-device-invalid",
      "The device input must be release or test.",
      "Pick release or test.",
    );
  // The test device's model is the dispatch's own input: the release's variable names the release
  // pool's model, and the test pool serves only its own.
  const input = env.POOL_FLEET_MODEL?.trim() || undefined;
  if (input !== undefined && choice === "release")
    return refuse(
      "model-input-release",
      "The model input is for the test device only; the release's device uses its own release setting.",
      "Leave model empty with device release, or pick device test.",
    );
  if (input !== undefined && !modelName.test(input))
    return refuse(
      "model-input-invalid",
      "The model input is not a model name.",
      "Name one model the test pool serves, such as emulated-chat.",
    );
  try {
    if (choice === "release")
      return {
        client: new PoolAcceptanceClient(),
        credential: acceptanceCredential(env),
        model: env.POOL_ACCEPTANCE_MODEL?.trim() || undefined,
        device: "release",
      };
    const test = acceptanceTestDevice(env);
    const device = {
      client: new PoolAcceptanceClient(),
      credential: acceptanceCredential(env, Date.now, testDeviceSecret),
      model: input,
      device: "test" as const,
    };
    if (!isAcceptanceIdentity(test)) return device;
    return {
      ...device,
      pool: test.pool,
      access: {
        token: await mint(acceptanceSigningKey(env), {
          pool: test.pool,
          owner: acceptanceIdentity,
          organization: acceptanceIdentity,
          exp: Math.floor(now() / 1000) + ownerTokenLifetimeSeconds,
        }),
        owner: acceptanceIdentity,
      },
    };
  } catch (error) {
    if (error instanceof AcceptanceDeviceRefused)
      return missing(`${error.field}: ${error.why}.`, `${error.fix}.`);
    throw error;
  }
}

export async function dependenciesFromEnvironment(
  env: NodeJS.ProcessEnv,
): Promise<DispatchDependencies> {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID ?? "";
  return {
    cloudflare: { accountId, apiToken: env.CLOUDFLARE_API_TOKEN ?? "", fetch: globalThis.fetch },
    controller: (worker) => ({
      accountId,
      worker,
      signingKey: env.POOL_DEPLOYMENT_KEY ?? "",
      code: checkoutControllerCode,
      directory: join(env.RUNNER_TEMP ?? "", "pool-fleet-operator"),
    }),
    acceptance: await acceptanceFromEnvironment(env),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
    log: (line) => process.stdout.write(`${line}\n`),
  };
}
