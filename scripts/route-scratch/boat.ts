/**
 * One short-lived Boat machine for the route proof: the test's own tailnet control server and exit
 * node, outside the runtime adapter, so the proof can show that nothing leaves from the gateway's
 * address.
 *
 * Boat stops the machine at its creation-time `ttlSeconds`, whether or not this job is alive; a
 * stopped machine costs no compute but keeps its disk until deleted. Every run therefore deletes it
 * on success, on any failure after Boat accepted the create, and by a label sweep before and after,
 * then reads it back as gone; a scheduled sweep catches a run whose runner was lost. The token never
 * leaves the request header, and the machine's address never reaches an error or a log: callers get
 * it only as a value to compare.
 */
import { exitRunLimits } from "./settings.ts";

export const boatOrigin = "https://boat.dev/api/v1";
/** The label every machine of this test carries, and the only one a sweep deletes. */
export const machineLabel = "basalt-route-scratch";
export const machineLabelValue = "s1380";
export const machineNamePrefix = "basalt-route-scratch-";
/** Boat's smallest size: enough for one control server and one exit node. */
export const machineType = "small";
/**
 * The network policy the run sets on its own machine, and on nothing else: Boat keeps a policy per
 * machine, and it goes with the machine, which has no snapshots and is deleted at the end.
 * - Inbound open: the gateway's containers reach the control server, its STUN, the exit's
 *   WireGuard port and the echo from no known address. The machine's own firewall then drops
 *   everything else inbound.
 * - Outbound open: the exit's direct path dials the gateway's endpoint, which nobody knows in
 *   advance, and the setup pulls its pinned images.
 * A key with network.write sets it. A key without may still send it when it is what the machine
 * would get anyway; otherwise Boat refuses the create, and the probe stops the run there.
 */
export const machineNetworkPolicy = { mode: "open", inbound: "open" } as const;
/** Boat's codes for a policy the key may not set or no host can enforce: the run stops there. */
export const networkPolicyRefusals = new Set([
  "api_key_action_forbidden",
  "network_policy_managed",
  "network_policy_unsupported",
]);

/** The longest lifetime a machine is created with; Boat stops it at this deadline. */
export const maxLifetimeSeconds = exitRunLimits.lifetime * 60;

const requestTimeoutMs = 30_000;
const readyTimeoutMs = 5 * 60_000;
const deleteTimeoutMs = 3 * 60_000;
const pollMs = 2_000;
/** The client's own limits: the knobs the worst-case tests' slow Boat turns. */
export const boatTimings = { requestMs: requestTimeoutMs, deleteMs: deleteTimeoutMs, pollMs };
/**
 * What a sweep keeps free for one more delete before it starts one: the delete's own wait, the
 * request that starts it, the poll and the requests that can run past the wait.
 * `worst-case.test.ts` measures a delete at its slowest against it.
 */
export const deleteRoomMs = deleteTimeoutMs + 3 * requestTimeoutMs + pollMs;
const maxPages = 50;
/** Boat's sandbox id ("bx_" and up to 32 letters and digits), the only shape a recorded id may take. */
export const machineIdShape = /^bx_[A-Za-z0-9]{1,32}$/u;
const sandboxId = machineIdShape;
export const isSandboxId = (value: string) => sandboxId.test(value);
const machineName = new RegExp(`^${machineNamePrefix}[a-z0-9-]{1,40}$`, "u");
const readyStates = new Set(["ready", "idle", "running"]);
const deadStates = new Set(["error", "cancelled", "archiving", "archived"]);

export type BoatErrorCode =
  | "boat_props_refused"
  | "boat_request_failed"
  | "boat_response_invalid"
  | "boat_machine_not_ready"
  | "boat_machine_no_ipv4"
  | "boat_delete_incomplete"
  | "boat_cleanup_failed"
  | "boat_sweep_incomplete"
  | "boat_exec_failed"
  | "boat_exec_truncated"
  | "boat_network_policy_unexpected"
  | "boat_network_policy_refused"
  | "boat_destroy_refused"
  | "boat_id_not_kept";

/** Its message carries the code, the HTTP status and Boat's own error code, and nothing else. */
export class BoatError extends Error {
  readonly code: BoatErrorCode;
  readonly status: number | undefined;
  readonly boatCode: string | undefined;
  constructor(code: BoatErrorCode, status?: number, boatCode?: string) {
    super([code, status, boatCode].filter((part) => part !== undefined).join(" "));
    this.name = "BoatError";
    this.code = code;
    this.status = status;
    this.boatCode = boatCode;
  }
}

export interface BoatDependencies {
  readonly fetch: typeof globalThis.fetch;
  /** Read at each request, so the value is never held in a field that might be serialised. */
  readonly token: () => string;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /**
   * The destroy step's client: it lists, reads and deletes machines, and refuses before sending
   * anything else, so nothing in that step needs a machine that is running.
   */
  readonly destroyOnly?: boolean;
  /**
   * Told each new machine's id and name the moment Boat accepts its create, before it is ready, so
   * a later step can look it up by id. If it throws, the create fails and the machine is deleted.
   */
  readonly onCreated?: (id: string, name: string) => Promise<void>;
}

/** What a destroy-only client may send: a machine stopped at its cap answers all of it. */
const destroyRequests: ReadonlyArray<readonly [string, RegExp]> = [
  ["GET", /^\/sandboxes(?:\?[^/]*)?$/u],
  ["GET", /^\/sandboxes\/[A-Za-z0-9_-]+$/u],
  ["DELETE", /^\/sandboxes\/[A-Za-z0-9_-]+$/u],
  ["GET", /^\/deletion-operations\/[A-Za-z0-9_-]+$/u],
];

export interface MachineRequest {
  /** `basalt-route-scratch-<run>-<attempt>`: unique per create, so a replayed key never recurs. */
  readonly name: string;
  /**
   * Runs once at boot through bash as `user`, whose sudo needs no password. It holds no secret:
   * Boat, the plan and the state all keep it.
   */
  readonly setupScript: string;
  readonly ttlSeconds?: number;
}

export interface Machine {
  readonly sandboxId: string;
  /** The machine's public IPv4, or "" when Boat reports none. Compare it; never print it. */
  readonly address: string;
}

export interface CommandResult {
  /** null when Boat stopped the command at its timeout. */
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface Listed {
  readonly id: string;
  readonly name: unknown;
  readonly labels: Record<string, unknown> | undefined;
  readonly ip: unknown;
}

/** A routable IPv4: not private, shared (CGNAT), loopback, link-local, "this network" or multicast. */
export const isPublicIPv4 = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^\d{1,3}(\.\d{1,3}){3}$/u.test(value)) return false;
  const [a, b] = value.split(".").map(Number) as [number, number, number, number];
  if (value.split(".").some((part) => Number(part) > 255)) return false;
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
};

const safeBoatCode = (value: unknown) =>
  typeof value === "string" && /^[a-z0-9_]{1,64}$/u.test(value) && !value.startsWith("boat_")
    ? value
    : undefined;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;

const ours = (item: Listed) =>
  typeof item.name === "string" &&
  machineName.test(item.name) &&
  item.labels?.[machineLabel] === machineLabelValue;

export function boatClient(deps: BoatDependencies) {
  const request = async (
    method: "GET" | "POST" | "DELETE",
    path: string,
    options: {
      body?: unknown;
      headers?: Record<string, string>;
      allow404?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<Record<string, unknown> | undefined> => {
    if (
      deps.destroyOnly &&
      !destroyRequests.some(([allowed, shape]) => allowed === method && shape.test(path))
    )
      throw new BoatError("boat_destroy_refused");
    let response: Response;
    try {
      response = await deps.fetch(`${boatOrigin}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${deps.token()}`,
          Accept: "application/json",
          ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
          ...options.headers,
        },
        signal: AbortSignal.timeout(options.timeoutMs ?? requestTimeoutMs),
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
    } catch {
      // The cause is dropped on purpose: an invalid-header error would quote the token.
      throw new BoatError("boat_request_failed");
    }
    if (response.status === 404 && options.allow404) return undefined;
    const body = record(await response.json().catch(() => undefined));
    if (!response.ok) {
      throw new BoatError("boat_request_failed", response.status, safeBoatCode(body?.code));
    }
    if (!body) throw new BoatError("boat_response_invalid", response.status);
    return body;
  };

  const sandboxOf = (body: Record<string, unknown> | undefined) => record(body?.sandbox);

  const get = async (id: string) =>
    sandboxOf(await request("GET", `/sandboxes/${id}`, { allow404: true }));

  /**
   * Everything Boat returns for this test's label, refusing any response shape it doesn't
   * recognise, so a wrong guess about the shape can never read as "nothing left".
   */
  const list = async (): Promise<Listed[]> => {
    const items: Listed[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page += 1) {
      const query = new URLSearchParams({
        label: `${machineLabel}=${machineLabelValue}`,
        limit: "200",
      });
      if (cursor) query.set("cursor", cursor);
      const body = await request("GET", `/sandboxes?${query}`);
      if (!Array.isArray(body?.sandboxes)) throw new BoatError("boat_response_invalid");
      for (const item of body.sandboxes) {
        const sandbox = record(item);
        if (typeof sandbox?.id !== "string" || !sandboxId.test(sandbox.id))
          throw new BoatError("boat_response_invalid");
        items.push({
          id: sandbox.id,
          name: sandbox.name,
          labels: record(sandbox.labels),
          ip: sandbox.ip,
        });
      }
      const pageInfo = record(body.pageInfo);
      if (pageInfo?.hasMore !== true) return items;
      if (typeof pageInfo.nextCursor !== "string" || pageInfo.nextCursor === "")
        throw new BoatError("boat_response_invalid");
      cursor = pageInfo.nextCursor;
    }
    throw new BoatError("boat_response_invalid");
  };

  /** Deletes the machine and waits until Boat says it is gone, then reads it back as gone. */
  const remove = async (id: string): Promise<void> => {
    if (!sandboxId.test(id)) throw new BoatError("boat_props_refused");
    const accepted = await request("DELETE", `/sandboxes/${id}`, {
      headers: { "X-Ascii-Confirm-Delete": id },
      allow404: true,
    });
    const operation = record(accepted?.operation);
    const operationId = typeof operation?.id === "string" ? operation.id : undefined;
    const deadline = deps.now() + deleteTimeoutMs;
    if (operationId !== undefined) {
      if (!/^[A-Za-z0-9_-]{1,80}$/u.test(operationId)) throw new BoatError("boat_response_invalid");
      for (;;) {
        const read = record(
          (await request("GET", `/deletion-operations/${operationId}`, { allow404: true }))
            ?.operation,
        );
        if (read === undefined || read.status === "completed") break;
        if (deps.now() > deadline) throw new BoatError("boat_delete_incomplete");
        await deps.sleep(pollMs);
      }
    }
    // The read-back: a deleted machine is absent from Boat, whatever the operation said.
    for (;;) {
      if ((await get(id)) === undefined) return;
      if (deps.now() > deadline) throw new BoatError("boat_delete_incomplete");
      await deps.sleep(pollMs);
    }
  };

  /** This test's machine with exactly this name, if Boat holds one. */
  const findByName = async (name: string): Promise<Machine | undefined> => {
    const found = (await list()).find((item) => ours(item) && item.name === name);
    if (!found) return undefined;
    return { sandboxId: found.id, address: isPublicIPv4(found.ip) ? found.ip : "" };
  };

  return {
    findByName,
    remove,
    /**
     * The machine with this id in any state, or undefined once Boat answers not found. One
     * without this test's label is refused, so a recorded id can never delete another machine.
     */
    ownMachine: async (id: string) => {
      if (!sandboxId.test(id)) throw new BoatError("boat_props_refused");
      const sandbox = await get(id);
      // Boat reports a cancelled machine once, without its labels, and then answers not found.
      if (sandbox === undefined || sandbox.state === "cancelled") return undefined;
      if (record(sandbox.labels)?.[machineLabel] !== machineLabelValue)
        throw new BoatError("boat_props_refused");
      return { state: sandbox.state };
    },
    /** How many machines Boat still returns under this test's label, ours or not. */
    remaining: async () => (await list()).length,
    /**
     * Deletes every machine of this test, trying each even when one fails. It fails when any
     * deletion failed, or when Boat returned a machine under this label that isn't recognisably
     * this test's: that one is left alone and reported, never silently dropped.
     */
    /**
     * Deletes every machine of this test the label list returns. Given `deleteBy`, it starts no
     * delete without `deleteRoomMs` left before it; one it couldn't reach makes the sweep incomplete.
     */
    sweep: async (options: { readonly deleteBy?: number } = {}): Promise<number> => {
      const items = await list();
      let failed = items.some((item) => !ours(item));
      let deleted = 0;
      for (const item of items.filter(ours)) {
        if (options.deleteBy !== undefined && deps.now() + deleteRoomMs > options.deleteBy) {
          failed = true;
          continue;
        }
        try {
          await remove(item.id);
          deleted += 1;
        } catch {
          failed = true;
        }
      }
      if (failed) throw new BoatError("boat_sweep_incomplete");
      return deleted;
    },
    /**
     * Runs one shell command on the machine through Boat's agent. Neither the command (it may hold a
     * certificate or a pre-auth key) nor its output (it may hold tailnet addresses) ever reaches an
     * error; Boat runs a command once and never retries it, so neither does this.
     */
    exec: async (
      id: string,
      command: string,
      options: { readonly timeoutSeconds: number },
    ): Promise<CommandResult> => {
      const { timeoutSeconds } = options;
      if (
        !sandboxId.test(id) ||
        command.length === 0 ||
        !Number.isInteger(timeoutSeconds) ||
        timeoutSeconds < 1 ||
        timeoutSeconds > 600
      )
        throw new BoatError("boat_props_refused");
      let body: Record<string, unknown> | undefined;
      try {
        body = await request("POST", `/sandboxes/${id}/commands`, {
          body: { command, timeoutSeconds },
          // Boat answers only when the command ends, so the call outlives the command's own limit.
          timeoutMs: (timeoutSeconds + 15) * 1000,
        });
      } catch (error) {
        if (
          error instanceof BoatError &&
          error.code === "boat_request_failed" &&
          error.status !== undefined
        )
          throw new BoatError("boat_exec_failed", error.status, error.boatCode);
        throw error;
      }
      if (body?.stdoutTruncated === true) throw new BoatError("boat_exec_truncated");
      const exitCode = body?.exitCode;
      if (
        (exitCode !== null && !Number.isInteger(exitCode)) ||
        typeof body?.stdout !== "string" ||
        typeof body.stderr !== "string"
      )
        throw new BoatError("boat_response_invalid");
      return { exitCode: exitCode as number | null, stdout: body.stdout, stderr: body.stderr };
    },
    /**
     * The machine as Boat holds it now, or undefined once it is gone. `ttlSeconds`, `createdAt`
     * and `archiveAfter` are Boat's own record of when it stops the machine by itself.
     */
    read: async (id: string) => {
      const sandbox = await get(id);
      if (sandbox === undefined) return undefined;
      return {
        sandboxId: id,
        address: isPublicIPv4(sandbox.ip) ? sandbox.ip : "",
        state: sandbox.state,
        ttlSeconds: sandbox.ttlSeconds,
        archiveAfter: sandbox.archiveAfter,
        createdAt: sandbox.createdAt,
      };
    },
    /** The machine's network policy as Boat enforces it (`network` of `GET …/network`). */
    networkPolicy: async (id: string): Promise<unknown> => {
      if (!sandboxId.test(id)) throw new BoatError("boat_props_refused");
      return (await request("GET", `/sandboxes/${id}/network`))?.network;
    },
    /**
     * Creates exactly one machine and waits until it runs with a public IPv4. On any failure after
     * Boat may have accepted the create, the machine is found (by id, or else by its unique name)
     * and deleted before the error is thrown; a cleanup that fails is never swallowed.
     */
    create: async (input: MachineRequest): Promise<Machine> => {
      const ttl = input.ttlSeconds ?? maxLifetimeSeconds;
      if (
        !machineName.test(input.name) ||
        !Number.isInteger(ttl) ||
        ttl < 60 ||
        ttl > maxLifetimeSeconds ||
        input.setupScript.length === 0 ||
        input.setupScript.length > 65_536
      )
        throw new BoatError("boat_props_refused");
      const post = () =>
        request("POST", "/sandboxes", {
          headers: { "Idempotency-Key": input.name },
          body: {
            type: machineType,
            ttlSeconds: ttl,
            name: input.name,
            labels: { [machineLabel]: machineLabelValue },
            snapshots: false,
            // None of the account's secrets attach, and Boat keeps no command or output history:
            // commands carry pre-auth keys and certificates, and their output tailnet addresses.
            noEnv: true,
            monitoring: false,
            network: machineNetworkPolicy,
            setupScript: input.setupScript,
          },
        });
      let id: string | undefined;
      try {
        let created: Record<string, unknown> | undefined;
        try {
          created = await post();
        } catch (error) {
          // A lost answer or a server error may follow an accepted create. The same key replays it.
          if (!(error instanceof BoatError) || (error.status !== undefined && error.status < 500))
            throw error;
          created = await post();
        }
        const createdId = sandboxOf(created)?.id;
        if (typeof createdId !== "string" || !sandboxId.test(createdId))
          throw new BoatError("boat_response_invalid");
        id = createdId;
        // Its error may name a path; only a code leaves the client.
        await deps.onCreated?.(id, input.name).catch(() => {
          throw new BoatError("boat_id_not_kept");
        });
        const deadline = deps.now() + readyTimeoutMs;
        for (;;) {
          const sandbox = await get(id);
          const state = sandbox?.state;
          if (sandbox === undefined || (typeof state === "string" && deadStates.has(state)))
            throw new BoatError("boat_machine_not_ready");
          if (typeof state === "string" && readyStates.has(state) && sandbox.ip != null) {
            if (!isPublicIPv4(sandbox.ip)) throw new BoatError("boat_machine_no_ipv4");
            return { sandboxId: id, address: sandbox.ip };
          }
          if (deps.now() > deadline) throw new BoatError("boat_machine_not_ready");
          await deps.sleep(pollMs);
        }
      } catch (error) {
        try {
          const leftover = id ?? (await findByName(input.name))?.sandboxId;
          if (leftover !== undefined) await remove(leftover);
        } catch {
          throw new BoatError("boat_cleanup_failed");
        }
        throw error;
      }
    },
  };
}

export type BoatClient = ReturnType<typeof boatClient>;
