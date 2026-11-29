import type { Account } from "../../apps/pool/contract.ts";
import { ChunkStorage, type UsageStorage } from "./usage-storage.ts";

export interface HomeViewData {
  usageCreditPolicy?: import("../../apps/pool/usage-credits-contract.ts").UsageCreditPolicy;
  accounts: Account[];
  readAt: { membership: string; credentials?: string; quota?: string };
}
type Storage = Pick<UsageStorage, "get" | "put"> & Partial<Omit<UsageStorage, "get" | "put">>;
interface Revision {
  all: number;
  pools: Record<string, number>;
}
interface Saved {
  revision: string;
  data: HomeViewData;
}
const revisionsKey = "pool-view-revisions-v1";
const snapshotKey = (pool: string) => `pool-view-snapshot-v1:${pool}`;

/**
 * A fresh read that could not be saved is saved again once invalidations pause this long: longer
 * than a page's own 2 s settle, so an open page's read saves it first and this one never runs.
 */
const saveQuietMs = 3_000;
/** At most this many tries at that save, waiting at most this long; the next read starts again. */
const saveTries = 3;
/** A fresh read this recent means a page is open, whose own next read saves the view first. */
const pageOpenMs = 30_000;
/** How long the save gives an open page's read to begin. */
const pageReadMs = 2_000;
const saveWaitMs = 60_000;

/** Only complete public account data is retained. Caller authority stays outside this cache. */
export class PoolViewSnapshots {
  private queue: Promise<unknown> = Promise.resolve();
  private revalidations = new Map<string, Promise<HomeViewData>>();
  private storage: ChunkStorage;
  private defer: (work: Promise<void>) => void;
  private now: () => number;
  /** When each pool's view, or every view (`*`), was last invalidated in this process. */
  private invalidatedAt = new Map<string, number>();
  private saving = new Set<string>();
  private saveAgain = new Set<string>();
  /** When a read of each pool's view last started, and when a fresh one was last asked for. */
  private readStartedAt = new Map<string, number>();
  private freshAt = new Map<string, number>();
  constructor(
    storage: Storage,
    defer: (work: Promise<void>) => void,
    now: () => number = Date.now,
  ) {
    this.now = now;
    this.storage = new ChunkStorage({
      get: storage.get.bind(storage),
      put: storage.put.bind(storage),
      delete: (key) => (storage.delete ? storage.delete(key) : storage.put(key, null)),
      ...(storage.transaction ? { transaction: storage.transaction.bind(storage) } : {}),
    });
    this.defer = defer;
  }

  private run<A>(work: () => Promise<A>): Promise<A> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => {});
    return next;
  }
  private async revision(pool: string): Promise<string> {
    const value = await this.storage.get<Revision>(revisionsKey);
    return `${value?.all ?? 0}:${value?.pools[pool] ?? 0}`;
  }
  private saved(pool: string): Promise<Saved | undefined> {
    return this.run(async () => {
      const saved = await this.storage.get<Saved>(snapshotKey(pool));
      return saved &&
        Array.isArray(saved.data.accounts) &&
        saved.revision === (await this.revision(pool))
        ? saved
        : undefined;
    });
  }
  async invalidate(pool?: string): Promise<void> {
    this.invalidatedAt.set(pool ?? "*", this.now());
    await this.run(async () => {
      const revision = (await this.storage.get<Revision>(revisionsKey)) ?? { all: 0, pools: {} };
      if (pool === undefined) revision.all++;
      else revision.pools[pool] = (revision.pools[pool] ?? 0) + 1;
      await this.storage.put(revisionsKey, revision);
    });
  }
  private revalidate(pool: string, read: () => Promise<HomeViewData>): Promise<HomeViewData> {
    const previous = this.revalidations.get(pool);
    if (previous) return previous;
    // One read answers. A membership or account change during it cannot republish the old view:
    // the view is saved now only if nothing changed, otherwise once invalidations pause.
    const work = (async () => {
      const { data, committed } = await this.readOnce(pool, read);
      if (!committed) this.saveWhenQuiet(pool, read);
      return data;
    })().finally(() => {
      if (this.revalidations.get(pool) === work) this.revalidations.delete(pool);
    });
    this.revalidations.set(pool, work);
    this.defer(
      work.then(
        () => {},
        () => {},
      ),
    );
    return work;
  }
  /** The saved view, without reading Home or starting a revalidation. */
  async retained(pool: string): Promise<HomeViewData | undefined> {
    return (await this.saved(pool))?.data;
  }
  /** Reads once; saves only when nothing invalidated the view meanwhile. */
  private async readOnce(pool: string, read: () => Promise<HomeViewData>) {
    this.readStartedAt.set(pool, this.now());
    const revision = await this.run(() => this.revision(pool));
    const data = await read();
    const committed = await this.run(async () => {
      if (revision !== (await this.revision(pool))) return false;
      await this.storage.put(snapshotKey(pool), { revision, data } satisfies Saved);
      return true;
    });
    return { data, committed };
  }
  private quietFor(pool: string) {
    const last = Math.max(
      this.invalidatedAt.get(pool) ?? -Infinity,
      this.invalidatedAt.get("*") ?? -Infinity,
    );
    return this.now() - last;
  }
  /**
   * Under steady invalidations no read could be saved, and every later mount would miss. Once
   * they pause, one read saves the view; it never reads while they continue.
   */
  private saveWhenQuiet(pool: string, read: () => Promise<HomeViewData>) {
    // A read overtaken while a save runs asks again once that save ends.
    if (this.saving.has(pool)) {
      this.saveAgain.add(pool);
      return;
    }
    this.saving.add(pool);
    const work = (async () => {
      let since = this.now();
      const giveUpAt = since + saveWaitMs;
      let gaveWay = false;
      // Only its own reads count as tries; giving way to other reads does not.
      for (let tries = 0; tries < saveTries;) {
        for (let quiet = this.quietFor(pool); quiet < saveQuietMs; quiet = this.quietFor(pool)) {
          if (this.now() >= giveUpAt) return;
          await new Promise((resolve) => setTimeout(resolve, saveQuietMs - quiet));
        }
        if (await this.saved(pool)) return;
        // A page is open: its own read follows its settle, a little after this one would; give
        // it one more quiet window.
        if (!gaveWay && this.now() - (this.freshAt.get(pool) ?? -Infinity) < pageOpenMs) {
          gaveWay = true;
          await new Promise((resolve) => setTimeout(resolve, pageReadMs));
        }
        // Another read started meanwhile: let it save instead, then look again.
        if ((this.readStartedAt.get(pool) ?? -Infinity) > since) {
          since = this.now();
          await this.revalidations.get(pool)?.catch(() => {});
          continue;
        }
        if (this.now() >= giveUpAt) return;
        tries++;
        const { committed } = await this.readOnce(pool, read);
        since = this.now();
        if (committed) return;
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.saving.delete(pool);
        if (this.saveAgain.delete(pool)) this.saveWhenQuiet(pool, read);
      });
    this.defer(work);
  }
  async view(pool: string, fresh: boolean, read: () => Promise<HomeViewData>) {
    const saved = fresh ? undefined : await this.saved(pool);
    if (saved && !fresh) {
      this.revalidate(pool, read);
      return { data: saved.data, source: "snapshot" as const, revalidationFailed: false };
    }
    try {
      if (fresh) {
        this.freshAt.set(pool, this.now());
        // A prior read may have captured its body before the caller's revision baseline; a
        // read that started after it arrived is joined.
        await this.revalidations.get(pool)?.catch(() => {});
      }
      const data = await this.revalidate(pool, read);
      return { data, source: "live" as const, revalidationFailed: false };
    } catch (error) {
      const retained = await this.saved(pool);
      if (!retained) throw error;
      return { data: retained.data, source: "snapshot" as const, revalidationFailed: true };
    }
  }
}
