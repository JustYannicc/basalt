import type { ChangeWatch, ChangeReceipt } from "apps/client";
import {
  capacityOnly,
  capacityReads,
  catchUp,
  combinable,
  summaryReads,
  versionOf,
  withRequests,
} from "./summary-snapshot.ts";
import { unconfirmed } from "./pool-view-controller.ts";
import type { PoolCapacityHistory } from "../capacity-contract.ts";
import type { PoolPersonalOverviewResult } from "../overview-contract.ts";
import type { PoolUsageSummaryResult } from "../usage-overview-contract.ts";
import type { Result } from "../index.ts";
import type { PoolApi } from "./api.ts";
import { managersOnly } from "./overview-data.ts";
import { retryReason } from "./read-retry.ts";
import {
  personalRange,
  summaryRange,
  type Breakdown,
  type RangeChoice,
  type SummaryBounds,
} from "./summary-model.ts";

const unreachable = {
  ok: false,
  error: "backend_unavailable",
  message: "Usage could not be read. Try again.",
} as const;

export interface SummaryState {
  readonly summary?: Result<PoolUsageSummaryResult>;
  readonly capacity?: Result<PoolCapacityHistory>;
  /** Only someone the summary refuses as a non-manager gets their own usage instead. */
  readonly personal?: Result<PoolPersonalOverviewResult>;
  /** Capacity and usage end at the same instant, so one verdict can rest on both. */
  readonly coherent: boolean;
  /** The exact bounds this answer was asked for; account reads pin to them. */
  readonly bounds?: SummaryBounds;
}

/** The usage shown beside capacity: a member's own usage, or the summary. */
const besideVersion = (versions: ReadonlyMap<string, string>) =>
  versions.get("personal") ?? versions.get("summary");

/** What the summary and capacity reads are for: one api, range key and breakdown. */
export interface SummaryQuery {
  readonly api: PoolApi;
  readonly key: string;
  readonly by: Breakdown;
}
export type SummarySnapshot = { readonly query: SummaryQuery; readonly value: SummaryState };
type Update<T> = T | ((previous: T) => T);

/** What the controller reads and writes; the hook gives it React's state, a test plain stores. */
export interface SummaryPorts {
  /** The range chosen when the page opens; `choose` changes it, and a load reads it when it begins. */
  readonly range: RangeChoice;
  /** The clock a new range ends at. */
  readonly now: () => number;
  readonly setSnapshot: (update: Update<SummarySnapshot | undefined>) => void;
  readonly setReading: (update: Update<object | undefined>) => void;
  readonly setFailed: (failed: { query: SummaryQuery; message: string } | undefined) => void;
}

/**
 * The usage summary and capacity, read through the change feed: summary and capacity publish
 * independently after their own accepted revision reads, are never shown side by side under
 * different members or accounts, and catch up together. One controller lives as long as the page;
 * what it keeps (the last capacity, a capacity read in flight) carries across queries.
 */
export function summaryController(ports: SummaryPorts) {
  const { setSnapshot, setReading, setFailed } = ports;
  const latest = { id: 0 };
  let choice = ports.range;
  let watch: ChangeWatch | undefined;
  let capacityWatch: ChangeWatch | undefined;
  let capacityNeedsRead = false;
  /**
   * The version of the usage shown beside capacity (the summary, or a member's own usage), the
   * load still running, if any, and whether a capacity read was put off until it ends.
   */
  let shownSummary: string | undefined;
  let loading: number | undefined;
  let capacityOwed = false;
  let kept:
    | {
        api: PoolApi;
        key: string;
        bounds: SummaryBounds;
        capacity: NonNullable<SummaryState["capacity"]>;
        version: string;
      }
    | undefined;
  let capacityRead:
    | {
        api: PoolApi;
        key: string;
        bounds: SummaryBounds;
        now: number;
        controller: AbortController;
        publish: (value: NonNullable<SummaryState["capacity"]>, version: string) => void;
        reject: (error: unknown) => void;
        finish: () => void;
      }
    | undefined;
  const load = async (query: SummaryQuery, fresh = true) => {
    const { api, key, by } = query;
    const current = watch;
    const currentCapacity = capacityWatch;
    if (current === undefined || currentCapacity === undefined) return;
    const pending = latest;
    const id = ++pending.id;
    // A newer load takes over an older one's capacity read, so only the latest one counts.
    loading = id;
    const marker = {};
    setReading(marker);
    setFailed(undefined);
    const ongoing =
      capacityRead?.api === api && capacityRead.key === key ? capacityRead : undefined;
    const reuse =
      !fresh && ongoing === undefined && kept?.api === api && kept.key === key ? kept : undefined;
    const now = ongoing?.now ?? (reuse ? Date.parse(reuse.bounds.to) : ports.now());
    const bounds = ongoing?.bounds ?? reuse?.bounds ?? summaryRange(choice, now);
    let pieces: Omit<SummaryState, "coherent" | "bounds"> = reuse
      ? { capacity: reuse.capacity }
      : {};
    const versions = new Map<keyof typeof pieces, string>();
    if (reuse) versions.set("capacity", reuse.version);
    let remaining = reuse ? 1 : 2;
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
      // The parts shown side by side catch up: at once across a member or account change, once
      // usage settles when only usage moved between them.
      const due = catchUp(
        [besideVersion(versions), versions.get("capacity")].filter(
          (version): version is string => version !== undefined,
        ),
      );
      if (due === "now") current.request();
      else if (due === "settle") current.request({ settle: true });
    };
    const publish = (next: typeof pieces, version: string) => {
      if (id !== pending.id) return;
      pieces = { ...pieces, ...next };
      for (const part of Object.keys(next) as (keyof typeof pieces)[]) versions.set(part, version);
      const { summary } = pieces;
      if (summary === undefined) return;
      shownSummary = besideVersion(versions);
      // Capacity read under other members or accounts than the usage beside it is never shown
      // with it; it shows again once both are read under the same ones.
      const capacity = combinable(shownSummary, versions.get("capacity"))
        ? pieces.capacity
        : undefined;
      const answered =
        summary.ok && summary.value.from === bounds.from && summary.value.to === bounds.to;
      setFailed(undefined);
      setSnapshot({
        query,
        value: {
          ...pieces,
          bounds,
          capacity:
            capacity?.ok && summary.ok
              ? { ok: true, value: withRequests(capacity.value, summary.value) }
              : capacity,
          coherent:
            answered &&
            capacity?.ok === true &&
            capacity.value.to === Date.parse(bounds.to) &&
            new Set(versions.values()).size === 1,
        },
      });
    };
    const reject = (error: unknown) => {
      const reason = retryReason(error);
      if (id !== pending.id || reason === undefined || reason === "hidden")
        return;
      setFailed({ query, message: unconfirmed });
      setSnapshot(
        (previous) =>
          previous ?? { query, value: { coherent: false, bounds, summary: unreachable } },
      );
    };
    const startCapacity = () => {
      const callbacks = {
        publish: (capacity: NonNullable<SummaryState["capacity"]>, version: string) => {
          if (id === pending.id) kept = { api, key, bounds, capacity, version };
          publish({ capacity }, version);
        },
        reject,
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
              entry.publish(capacity, versionOf(receipt));
            },
          )
          .catch((error: unknown) => entry.reject(error))
          .finally(() => {
            if (capacityRead === entry) capacityRead = undefined;
            entry.finish();
          });
      }
    };
    if (!reuse) startCapacity();
    try {
      const summary = await current.read(
        () => api.summary({ from: bounds.from, to: bounds.to, by }),
        (summary, _version, receipt) => {
          const version = versionOf(receipt);
          publish({ summary }, version);
          // A breakdown may reuse capacity only under the same accepted authority and heads.
          if (reuse && reuse.version !== version) {
            remaining++;
            startCapacity();
          }
        },
      );
      if (managersOnly(summary))
        await current.read(
          () => api.personalOverview(personalRange(choice, bounds, now)),
          (personal, _version, receipt) => publish({ personal }, versionOf(receipt)),
        );
    } catch (error) {
      reject(error);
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
        // Usage changes refresh both parts through load. Capacity-only changes keep usage.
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
          return;
        }
        const previous = kept;
        if (!previous || !receipt) return;
        const busy = loading !== undefined || capacityRead !== undefined;
        if (!capacityOnly(shownSummary, versionOf(receipt), busy)) {
          // A load running now may have read capacity before this change; read it once it ends.
          if (busy) capacityOwed = true;
          return;
        }
        const id = pending.id;
        const marker = {};
        setReading(marker);
        setFailed(undefined);
        const entry = {
          api,
          key,
          bounds: previous.bounds,
          now: Date.parse(previous.bounds.to),
          controller: new AbortController(),
          publish: (value: NonNullable<SummaryState["capacity"]>, version: string) => {
            if (id !== pending.id) return;
            // Read under other members or accounts than the summary on screen: it is not shown
            // beside that summary; both are read again at once.
            if (!combinable(shownSummary, version)) {
              watch?.request();
              return;
            }
            kept = { ...previous, capacity: value, version };
            setSnapshot((snapshot) =>
              snapshot?.query === query
                ? {
                    ...snapshot,
                    value: {
                      ...snapshot.value,
                      capacity:
                        value.ok && snapshot.value.summary?.ok
                          ? {
                              ok: true,
                              value: withRequests(value.value, snapshot.value.summary.value),
                            }
                          : value,
                      coherent: snapshot.value.coherent && version === shownSummary,
                    },
                  }
                : snapshot,
            );
          },
          reject: (error: unknown) => {
            const reason = retryReason(error);
            if (id === pending.id && reason !== undefined && reason !== "hidden")
              setFailed({ query, message: unconfirmed });
          },
          finish: () => setReading((value) => (value === marker ? undefined : value)),
        };
        capacityRead = entry;
        capacityNeedsRead = true;
        try {
          await capacity.read(
            () => api.capacity(entry.bounds.days, entry.now, entry.controller.signal),
            (value, _version, accepted) => {
              capacityNeedsRead = false;
              entry.publish(value, versionOf(accepted));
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
        shownSummary = undefined;
        setSnapshot(undefined);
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
        shownSummary = undefined;
        setSnapshot(undefined);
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

/** What the page shows from the controller's state for the query it asks for now. */
export function summaryShown(
  query: SummaryQuery,
  snapshot: SummarySnapshot | undefined,
  reading: object | undefined,
  failed: { query: SummaryQuery; message: string } | undefined,
) {
  const state = snapshot?.query === query ? snapshot.value : undefined;
  const shown = state ?? snapshot?.value;
  return {
    state: shown,
    updating: shown !== undefined && (state === undefined || reading !== undefined),
    by: snapshot?.query.by ?? query.by,
    member: managersOnly(shown?.summary),
    failed:
      failed?.query === query && (shown?.summary?.ok || shown?.personal?.ok)
        ? failed.message
        : undefined,
  };
}
