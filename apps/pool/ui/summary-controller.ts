import type { ChangeWatch, ChangeReceipt } from "apps/client";
import {
  capacityOnly,
  capacityReads,
  catchUp,
  combinable,
  readingsOf,
  summaryReads,
  versionOf,
} from "./summary-snapshot.ts";
import type { PoolCapacityHistory } from "../capacity-contract.ts";
import type { Result } from "../index.ts";
import type { PoolApi } from "./api.ts";
import { managersOnly } from "./overview-data.ts";
import { isAnswer } from "./read-answer.ts";
import { retryReason } from "./read-retry.ts";
import {
  besideVersion,
  capacityAnswered,
  capacityVersion,
  manages,
  noParts,
  personalAnswered,
  summaryAnswered,
  unread,
  usageFailing,
  type SummaryParts,
  type SummaryQuery,
} from "./summary-draw.ts";
import {
  personalRange,
  summaryRange,
  type RangeChoice,
  type SummaryBounds,
} from "./summary-model.ts";

export { summaryShown, type SummaryQuery, type SummaryState } from "./summary-draw.ts";
export type { SummaryParts } from "./summary-draw.ts";

type Update<T> = T | ((previous: T) => T);
type Capacity = Result<PoolCapacityHistory>;

/**
 * The pool answers capacity only up to five minutes after the time it is asked for; past four, a
 * readings move reads the whole page again instead of capacity at the last load's time.
 */
const staleBoundsMs = 4 * 60_000;

/** What the controller reads and writes; the hook gives it React's state, a test plain stores. */
export interface SummaryPorts {
  /** The range chosen when the page opens; `choose` changes it, and a load reads it when it begins. */
  readonly range: RangeChoice;
  /** The clock a new range ends at. */
  readonly now: () => number;
  /** The units' reads; what the page draws follows from them through `summaryShown` alone. */
  readonly setParts: (parts: SummaryParts) => void;
  readonly setReading: (update: Update<object | undefined>) => void;
}

/**
 * The usage summary and capacity, read through the change feed. Capacity is read only for someone
 * known to manage the pool, beside the usage once its manager answered. A load whose two units
 * disagree on members or accounts asks for one more load, never for a chain of them, and none
 * while usage fails. It writes only the units' reads, never what is drawn.
 */
export function summaryController(ports: SummaryPorts) {
  const { setReading } = ports;
  const latest = { id: 0 };
  let choice = ports.range;
  let watch: ChangeWatch | undefined;
  let capacityWatch: ChangeWatch | undefined;
  let capacityNeedsRead = false;
  let parts = noParts;
  const write = (next: SummaryParts) => {
    parts = next;
    ports.setParts(parts);
  };
  /** The load still running, if any, and whether a capacity read was put off until it ends. */
  let loading: number | undefined;
  let capacityOwed = false;
  /** A catch-up was asked for; the load that answers it asks for none itself. */
  let catching = false;
  let kept:
    | {
        api: PoolApi;
        key: string;
        bounds: SummaryBounds;
        version: string;
        /** The readings and samples it was read at, which `version` leaves out. */
        readings: string;
      }
    | undefined;
  let capacityRead:
    | {
        api: PoolApi;
        key: string;
        bounds: SummaryBounds;
        now: number;
        controller: AbortController;
        publish: (value: Capacity, version: string, readings: string) => void;
        reject: (error: unknown) => void;
        finish: () => void;
      }
    | undefined;
  const catchUpWith = (request: () => void) => {
    catching = true;
    request();
  };
  const load = async (query: SummaryQuery, fresh = true) => {
    const { api, key, by } = query;
    const current = watch;
    const currentCapacity = capacityWatch;
    if (current === undefined || currentCapacity === undefined) return;
    const pending = latest;
    const id = ++pending.id;
    const answersCatchUp = catching;
    catching = false;
    // A newer load takes over an older one's capacity read, so only the latest one counts.
    loading = id;
    const marker = {};
    setReading(marker);
    const manager = manages(parts);
    const ongoing =
      capacityRead?.api === api && capacityRead.key === key ? capacityRead : undefined;
    const reuse =
      !fresh && ongoing === undefined && kept?.api === api && kept.key === key ? kept : undefined;
    const now = ongoing?.now ?? (reuse ? Date.parse(reuse.bounds.to) : ports.now());
    const bounds = ongoing?.bounds ?? reuse?.bounds ?? summaryRange(choice, now);
    let remaining = 1;
    const finish = () => {
      if (--remaining !== 0) return;
      if (loading === id) loading = undefined;
      setReading((value) => (value === marker ? undefined : value));
      if (id !== pending.id) return;
      // A capacity read put off while this load ran is read now.
      if (capacityOwed) {
        capacityOwed = false;
        capacityWatch?.request({ settle: true });
      }
      // Usage that failed is read again by hints, handshakes and Try again, not by a catch-up.
      if (answersCatchUp || usageFailing(parts)) return;
      // The units drawn side by side catch up: at once across a member or account change, once
      // usage settles when only usage moved between them.
      const due = catchUp(
        [besideVersion(parts), capacityVersion(parts)].filter(
          (version): version is string => version !== undefined,
        ),
      );
      if (due === "now") catchUpWith(() => current.request());
      else if (due === "settle") catchUpWith(() => current.request({ settle: true }));
    };
    const reject = (error: unknown, part: "summary" | "personal" | "capacity") => {
      if (id === pending.id && retryReason(error) !== "hidden") write(unread(parts, part));
    };
    const startCapacity = () => {
      remaining++;
      const callbacks = {
        publish: (capacity: Capacity, version: string, readings: string) => {
          if (id !== pending.id) return;
          if (isAnswer(capacity)) kept = { api, key, bounds, version, readings };
          write(capacityAnswered(parts, { query, value: capacity, version }));
        },
        reject: (error: unknown) => reject(error, "capacity"),
        finish,
      };
      if (ongoing) Object.assign(ongoing, callbacks);
      else {
        const entry = { api, key, bounds, now, controller: new AbortController(), ...callbacks };
        capacityRead = entry;
        capacityNeedsRead = true;
        void currentCapacity
          .read(
            () => api.capacity(bounds.days, now, entry.controller.signal),
            (capacity, _version, receipt) => {
              capacityNeedsRead = false;
              entry.publish(capacity, versionOf(receipt), readingsOf(receipt));
            },
          )
          .catch((error: unknown) => entry.reject(error))
          .finally(() => {
            if (capacityRead === entry) capacityRead = undefined;
            entry.finish();
          });
      }
    };
    // A known manager's capacity reads beside the summary; otherwise only once it says manager.
    if (manager && !reuse) startCapacity();
    let part: "summary" | "personal" = "summary";
    try {
      const summary = await current.read(
        () => api.summary({ from: bounds.from, to: bounds.to, by }),
        (value, _version, receipt) => {
          const version = versionOf(receipt);
          if (id !== pending.id) return;
          write(summaryAnswered(parts, { query, bounds, summary: value, version }));
          if (!value.ok) return;
          // A breakdown may reuse capacity only under the same accepted authority and heads.
          if (!manager || (reuse && reuse.version !== version)) startCapacity();
        },
      );
      part = "personal";
      if (managersOnly(summary))
        await current.read(
          () => api.personalOverview(personalRange(choice, bounds, now)),
          (value, _version, receipt) => {
            if (id === pending.id)
              write(personalAnswered(parts, { query, value, version: versionOf(receipt) }));
          },
        );
    } catch (error) {
      reject(error, part);
    } finally {
      finish();
    }
  };
  /** Opens both watches; the returned function stops them and drops every read in flight. */
  const start = (query: SummaryQuery) => {
    const { api, key } = query;
    const pending = latest;
    let initial = true;
    let capacityPrimed = false;
    const capacity = api.changes().watch({
      ...capacityReads,
      confirmed: () => {
        // A data-free head check cannot settle a capacity read parked by hiding or failure.
        if (capacityNeedsRead) capacity.request();
      },
      refresh: async () => {
        // A member's page draws no capacity, so it reads none, not even its heads.
        if (!manages(parts)) return;
        // A first capacity read that was parked or failed has no earlier one to read again from:
        // the load reads it.
        if (capacityNeedsRead && kept === undefined) {
          watch?.request();
          return;
        }
        // Usage changes refresh both units through load. Capacity-only changes keep usage.
        let receipt: ChangeReceipt | undefined;
        await capacity.read(
          async () => undefined,
          (_value, _version, accepted) => {
            receipt = accepted;
          },
          { dataFree: true },
        );
        if (!capacityPrimed) {
          capacityPrimed = true;
          // Capacity kept from another breakdown is read again if readings moved since it was.
          if (!kept || !receipt || kept.readings === readingsOf(receipt)) return;
        }
        const previous = kept;
        if (!previous || !receipt) return;
        const busy = loading !== undefined || capacityRead !== undefined;
        if (!capacityOnly(besideVersion(parts), versionOf(receipt), busy)) {
          // A load running now may have read capacity before this change; read it once it ends.
          if (busy) capacityOwed = true;
          return;
        }
        // Capacity is read at the last load's time; too old for the pool, read the page again.
        if (ports.now() - Date.parse(previous.bounds.to) > staleBoundsMs) {
          watch?.request();
          return;
        }
        const id = pending.id;
        const marker = {};
        setReading(marker);
        const bounds = previous.bounds;
        const entry = {
          api,
          key,
          bounds,
          now: Date.parse(bounds.to),
          controller: new AbortController(),
          publish: (value: Capacity, version: string, readings: string) => {
            if (id !== pending.id) return;
            write(capacityAnswered(parts, { query, value, version }));
            if (!isAnswer(value)) return;
            // Read under other members or accounts than the usage drawn, it waits; both are
            // read again, once.
            if (!combinable(besideVersion(parts), version)) {
              catchUpWith(() => watch?.request());
              return;
            }
            kept = { ...previous, version, readings };
          },
          reject: (error: unknown) => {
            if (id === pending.id && retryReason(error) !== "hidden")
              write(unread(parts, "capacity"));
          },
          finish: () => setReading((value) => (value === marker ? undefined : value)),
        };
        capacityRead = entry;
        capacityNeedsRead = true;
        try {
          await capacity.read(
            () => api.capacity(bounds.days, entry.now, entry.controller.signal),
            (value, _version, accepted) => {
              capacityNeedsRead = false;
              entry.publish(value, versionOf(accepted), readingsOf(accepted));
            },
          );
        } catch (error) {
          entry.reject(error);
        } finally {
          if (capacityRead === entry) capacityRead = undefined;
          entry.finish();
        }
      },
      revoked: () => {
        kept = undefined;
        write(noParts);
      },
    });
    capacityWatch = capacity;
    const current = api.changes().watch({
      ...summaryReads,
      refresh: () => {
        const fresh = !initial;
        initial = false;
        return load(query, fresh);
      },
      revoked: () => {
        pending.id++;
        kept = undefined;
        capacityRead?.controller.abort();
        capacityRead = undefined;
        write(noParts);
      },
    });
    watch = current;
    return () => {
      pending.id++;
      capacityRead?.controller.abort();
      capacityRead = undefined;
      watch = undefined;
      current.stop();
      capacityWatch = undefined;
      capacity.stop();
    };
  };
  return {
    load,
    start,
    choose: (range: RangeChoice) => {
      choice = range;
    },
  };
}
