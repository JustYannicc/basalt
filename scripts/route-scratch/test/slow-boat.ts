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
  /** Moves the clock on by `ms` for the caller alone; other waits on the clock keep their own time. */
  readonly wait: (ms: number) => Promise<void>;
}

/** A clock whose every wait runs at once, one after the other: for code that waits in sequence. */
export function virtualClock(start = 0): VirtualClock {
  let t = start;
  const wait = async (ms: number) => {
    t += ms;
  };
  return { now: () => t, sleep: wait, wait };
}

/**
 * A clock for code that waits side by side: each wait is a timer, and `run` lets the work go on
 * until all of it waits, then fires the earliest timer, so parallel requests overlap as they would
 * and the clock reads the longest path, not the sum.
 */
export function eventClock() {
  let t = 0;
  const timers: Array<{ readonly at: number; readonly fire: () => void }> = [];
  const wait = (ms: number) =>
    new Promise<void>((fire) => {
      timers.push({ at: t + ms, fire });
    });
  const settle = async () => {
    for (let round = 0; round < 50; round += 1)
      await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    now: () => t,
    sleep: wait,
    wait,
    async run<A>(work: () => Promise<A>): Promise<A> {
      const result: { done?: { value: A } | { error: unknown } } = {};
      work().then(
        (value) => (result.done = { value }),
        (error: unknown) => (result.done = { error }),
      );
      for (;;) {
        await settle();
        if (result.done) break;
        timers.sort((a, b) => a.at - b.at);
        const next = timers.shift();
        if (!next) throw new Error("the work waits on nothing the clock holds");
        t = Math.max(t, next.at);
        next.fire();
      }
      if ("error" in result.done) throw result.done.error;
      return result.done.value;
    },
  };
}

export interface SlowMachine {
  readonly id: string;
  readonly name: string;
  readonly state: "running" | "archived";
  readonly listed: boolean;
  /**
   * How its deletion goes. "stuck" (the default): pending until the client's wait ends, answered at
   * its last moment, completed on the poll after it, and the machine still held. A number: done that
   * long after the DELETE answered, every poll in full, and the machine gone. "flicker": as late as
   * "stuck", then gone for one read, the delete's own read-back, and held again after it.
   */
  readonly deletes?: "stuck" | "flicker" | number;
  /** In the label list only the first time it is read, as a machine that stopped would be. */
  readonly listedOnce?: boolean;
}

/** As many machines as one label-list page holds; more make the list say there is another page. */
const pageLimit = 200;

export function slowBoat(
  clock: Pick<VirtualClock, "now" | "wait">,
  machines: readonly SlowMachine[],
) {
  const held = new Map(machines.map((machine) => [machine.id, machine]));
  const listedBefore = new Set<string>();
  const goneForOneRead = new Set<string>();
  /** Each deletion's machine and how it ends: the client's wait starts as the DELETE answers. */
  const operations = new Map<
    string,
    { readonly machine: SlowMachine; readonly answeredAt: number; readonly waitEnd: number }
  >();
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
      const running = operations.get(operation[1]!);
      if (!running) return json(404, { code: "not_found" });
      const { machine, answeredAt, waitEnd } = running;
      const mode = machine.deletes ?? "stuck";
      if (typeof mode === "number") {
        // Each poll answers at its cap, or the moment the deletion is done if that comes first, so
        // a delete can take any time from instant to the slowest.
        const toDone = answeredAt + mode - clock.now();
        await clock.wait(Math.max(0, Math.min(toDone, slowest)));
        const done = clock.now() >= answeredAt + mode;
        if (done) held.delete(machine.id);
        return json(200, {
          ok: true,
          operation: { id: operation[1], status: done ? "completed" : "pending" },
        });
      }
      // The poll in flight as the wait ends answers "pending" at that very moment: the client gives
      // up only past it, so it sleeps once more and polls again, in full, before the read-back.
      const toEnd = waitEnd - clock.now();
      await clock.wait(toEnd > slowest || toEnd < 0 ? slowest : toEnd);
      const done = clock.now() > waitEnd;
      if (done && mode === "flicker") goneForOneRead.add(machine.id);
      return json(200, {
        ok: true,
        operation: { id: operation[1], status: done ? "completed" : "pending" },
      });
    }
    const command = /^\/sandboxes\/bx_[A-Za-z0-9]+\/commands$/u.exec(path);
    if (command && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { timeoutSeconds?: number };
      // The client waits for a command its own timeout plus Boat's 15 s.
      await clock.wait(((body.timeoutSeconds ?? 0) + 15) * 1000 - 1);
      return json(200, { ok: true, exitCode: 0, stdout: "", stderr: "", stdoutTruncated: false });
    }
    await clock.wait(slowest);
    if (method === "GET" && /^\/sandboxes\/bx_[A-Za-z0-9]+\/network$/u.test(path))
      return json(200, {
        ok: true,
        network: { mode: "open", inbound: "open", source: "sandbox", status: "none" },
      });
    if (method === "GET" && path === "/sandboxes") {
      const listed = [...held.values()].filter(
        (machine) => machine.listed && !(machine.listedOnce && listedBefore.has(machine.id)),
      );
      for (const machine of listed) listedBefore.add(machine.id);
      return json(200, {
        ok: true,
        sandboxes: listed.slice(0, pageLimit).map(sandbox),
        pageInfo: {
          hasMore: listed.length > pageLimit,
          nextCursor: listed.length > pageLimit ? "page-2" : null,
        },
      });
    }
    const one = /^\/sandboxes\/(bx_[A-Za-z0-9]+)$/u.exec(path);
    if (one && method === "GET") {
      const machine = held.get(one[1]!);
      if (machine && goneForOneRead.delete(machine.id)) return json(404, { code: "not_found" });
      return machine
        ? json(200, { ok: true, sandbox: sandbox(machine) })
        : json(404, { code: "not_found" });
    }
    if (one && method === "DELETE") {
      const machine = held.get(one[1]!);
      if (!machine) return json(404, { code: "not_found" });
      deleted.push(machine.id);
      const id = `bdop_${machine.id.replace(/_/gu, "")}${deleted.length}`;
      operations.set(id, { machine, answeredAt: clock.now(), waitEnd: clock.now() + deleteMs });
      return json(202, { ok: true, operation: { id, status: "pending" } });
    }
    return json(400, { code: "invalid_request" });
  }) as typeof globalThis.fetch;
  return { fetch, deleted, held };
}
