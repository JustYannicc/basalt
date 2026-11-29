/**
 * Boat at its slowest, on a virtual clock: the fake the worst-case tests measure the real Boat
 * client against. It answers as late as the client allows at every one of its limits:
 * - every request takes all but a millisecond of the client's request limit;
 * - a deletion stays pending until the client's delete wait ends, answered at its last moment, and
 *   completes only on the poll after it, which runs in full;
 * - a machine whose deletion completed still reads as held, so the read-back after it runs too;
 * - a command on the machine answers a millisecond before its own request limit, with nothing done.
 * Machines it holds stay held, and those not `listed` are left out of the label list, as a list
 * that skipped stopped machines would.
 */
import { boatTimings, machineLabel, machineLabelValue } from "../boat.ts";

export interface VirtualClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly advance: (ms: number) => void;
}

export function virtualClock(start = 0): VirtualClock {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    advance: (ms) => {
      t += ms;
    },
  };
}

export interface SlowMachine {
  readonly id: string;
  readonly name: string;
  readonly state: "running" | "archived";
  readonly listed: boolean;
}

export function slowBoat(clock: VirtualClock, machines: readonly SlowMachine[]) {
  const held = new Map(machines.map((machine) => [machine.id, machine]));
  /** When the client's delete wait for each operation ends: it starts as the DELETE answers. */
  const waitEnds = new Map<string, number>();
  const deleted: string[] = [];
  const { requestMs, deleteMs } = boatTimings;
  const slowest = requestMs - 1;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const sandbox = (machine: SlowMachine) => ({
    id: machine.id,
    name: machine.name,
    state: machine.state,
    ip: machine.state === "running" ? "192.0.2.10" : null,
    labels: { [machineLabel]: machineLabelValue },
  });
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/api\/v1/u, "");
    const operation = /^\/deletion-operations\/(bdop_[A-Za-z0-9]+)$/u.exec(path);
    if (operation && method === "GET") {
      const waitEnd = waitEnds.get(operation[1]!) ?? Number.POSITIVE_INFINITY;
      // The poll in flight as the wait ends answers "pending" at that very moment: the client gives
      // up only past it, so it sleeps once more and polls again, in full, before the read-back.
      const toEnd = waitEnd - clock.now();
      clock.advance(toEnd > slowest || toEnd < 0 ? slowest : toEnd);
      const done = clock.now() > waitEnd;
      return json(200, {
        ok: true,
        operation: { id: operation[1], status: done ? "completed" : "pending" },
      });
    }
    const command = /^\/sandboxes\/bx_[A-Za-z0-9]+\/commands$/u.exec(path);
    if (command && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { timeoutSeconds?: number };
      // The client waits for a command its own timeout plus Boat's 15 s.
      clock.advance(((body.timeoutSeconds ?? 0) + 15) * 1000 - 1);
      return json(200, { ok: true, exitCode: 0, stdout: "", stderr: "", stdoutTruncated: false });
    }
    clock.advance(slowest);
    if (method === "GET" && path === "/sandboxes")
      return json(200, {
        ok: true,
        sandboxes: [...held.values()].filter((machine) => machine.listed).map(sandbox),
        pageInfo: { hasMore: false, nextCursor: null },
      });
    const one = /^\/sandboxes\/(bx_[A-Za-z0-9]+)$/u.exec(path);
    if (one && method === "GET") {
      const machine = held.get(one[1]!);
      return machine
        ? json(200, { ok: true, sandbox: sandbox(machine) })
        : json(404, { code: "not_found" });
    }
    if (one && method === "DELETE") {
      deleted.push(one[1]!);
      const id = `bdop_${one[1]!.replace(/_/gu, "")}${deleted.length}`;
      waitEnds.set(id, clock.now() + deleteMs);
      return json(202, { ok: true, operation: { id, status: "pending" } });
    }
    return json(400, { code: "invalid_request" });
  }) as typeof globalThis.fetch;
  return { fetch, deleted };
}
