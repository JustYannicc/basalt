/**
 * One short-lived Boat machine for the route proof: the test's own tailnet control server and exit
 * node, outside Cloudflare, so the proof can show that nothing leaves from the gateway's address.
 *
 * The machine can't outlive its run. Boat itself stops it at the creation-time `ttlSeconds`
 * (enforced on the machine, whether or not this job is alive), and every run deletes it on success,
 * on failure and by label sweep, then reads it back as gone. The token never leaves the request
 * header, and the machine's address never reaches an error or a log: callers get it only as a value
 * to compare.
 */

export const boatOrigin = "https://boat.dev/api/v1";
/** The label every machine of this test carries, and the only one a sweep deletes. */
export const machineLabel = "basalt-route-scratch";
export const machineLabelValue = "s1380";
export const machineNamePrefix = "basalt-route-scratch-";
/** Boat's smallest size: enough for one control server and one exit node. */
export const machineType = "small";
/** The hard lifetime, enforced by Boat on the machine itself. */
export const maxLifetimeSeconds = 5_400;

const readyTimeoutMs = 5 * 60_000;
const deleteTimeoutMs = 3 * 60_000;
const pollMs = 2_000;
const sandboxId = /^bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/u;
const machineName = new RegExp(`^${machineNamePrefix}[a-z0-9-]{1,40}$`, "u");
const readyStates = new Set(["ready", "idle", "running"]);
const deadStates = new Set(["error", "cancelled", "archiving", "archived"]);

export type BoatErrorCode =
  | "boat_props_refused"
  | "boat_request_failed"
  | "boat_response_invalid"
  | "boat_machine_not_ready"
  | "boat_machine_no_ipv4"
  | "boat_delete_incomplete";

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
}

export interface MachineRequest {
  readonly name: string;
  /** Runs once at boot as root: installs and starts the control server and the exit node. */
  readonly setupScript: string;
  readonly ttlSeconds?: number;
}

export interface Machine {
  readonly sandboxId: string;
  /** The machine's public IPv4. Compare it; never print it. */
  readonly address: string;
}

const isIPv4 = (value: unknown): value is string =>
  typeof value === "string" &&
  /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.test(value) &&
  value.split(".").every((part) => Number(part) <= 255);

const safeBoatCode = (value: unknown) =>
  typeof value === "string" && /^[a-z0-9_]{1,64}$/u.test(value) ? value : undefined;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;

export function boatClient(deps: BoatDependencies) {
  const request = async (
    method: "GET" | "POST" | "DELETE",
    path: string,
    options: { body?: unknown; headers?: Record<string, string>; allow404?: boolean } = {},
  ): Promise<Record<string, unknown> | undefined> => {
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
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
    } catch {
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

  /** Every machine this test ever created that still exists, by its label and name prefix. */
  const labelled = async (): Promise<string[]> => {
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page += 1) {
      const query = new URLSearchParams({
        label: `${machineLabel}=${machineLabelValue}`,
        namePrefix: machineNamePrefix,
        limit: "200",
      });
      if (cursor) query.set("cursor", cursor);
      const body = await request("GET", `/sandboxes?${query}`);
      const items = Array.isArray(body?.sandboxes) ? body.sandboxes : [];
      for (const item of items) {
        const sandbox = record(item);
        const labels = record(sandbox?.labels);
        // Boat filters by label already; this check refuses anything else it might return.
        if (
          typeof sandbox?.id === "string" &&
          sandboxId.test(sandbox.id) &&
          typeof sandbox.name === "string" &&
          machineName.test(sandbox.name) &&
          labels?.[machineLabel] === machineLabelValue
        )
          ids.push(sandbox.id);
      }
      const pageInfo = record(body?.pageInfo);
      cursor = typeof pageInfo?.nextCursor === "string" ? pageInfo.nextCursor : undefined;
      if (!pageInfo?.hasMore || !cursor) return ids;
    }
    throw new BoatError("boat_response_invalid");
  };

  return {
    labelled,
    remove,
    /** Deletes every machine of this test that a crashed earlier run may have left stopped. */
    sweep: async (): Promise<number> => {
      const ids = await labelled();
      for (const id of ids) await remove(id);
      return ids.length;
    },
    /** Whether the machine is absent from Boat. */
    gone: async (id: string) => (await get(id)) === undefined,
    /**
     * Creates exactly one machine and waits until it runs with a public IPv4. On any failure after
     * Boat accepted the create, the machine is deleted before the error is thrown.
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
      const created = await request("POST", "/sandboxes", {
        headers: { "Idempotency-Key": input.name },
        body: {
          type: machineType,
          ttlSeconds: ttl,
          name: input.name,
          labels: { [machineLabel]: machineLabelValue },
          snapshots: false,
          setupScript: input.setupScript,
        },
      });
      const id = sandboxOf(created)?.id;
      if (typeof id !== "string" || !sandboxId.test(id))
        throw new BoatError("boat_response_invalid");
      try {
        const deadline = deps.now() + readyTimeoutMs;
        for (;;) {
          const sandbox = await get(id);
          const state = sandbox?.state;
          if (sandbox === undefined || (typeof state === "string" && deadStates.has(state)))
            throw new BoatError("boat_machine_not_ready");
          if (typeof state === "string" && readyStates.has(state)) {
            if (!isIPv4(sandbox.ip)) throw new BoatError("boat_machine_no_ipv4");
            return { sandboxId: id, address: sandbox.ip };
          }
          if (deps.now() > deadline) throw new BoatError("boat_machine_not_ready");
          await deps.sleep(pollMs);
        }
      } catch (error) {
        await remove(id).catch(() => {});
        throw error;
      }
    },
  };
}

export type BoatClient = ReturnType<typeof boatClient>;
