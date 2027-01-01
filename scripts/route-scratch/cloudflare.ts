/**
 * What the scratch stage has in the account, found and deleted through the shared stage caller
 * (scripts/stage-cloudflare) by the stage's own prefix: container applications, Workers, the
 * Durable Object namespaces those Workers own, and the registry repositories its deploy pushed.
 * Nothing here builds a URL or holds the network: the caller refuses anything outside the prefix.
 */
import {
  REQUEST_TIMEOUT_MS,
  isCloudflareApiError,
  stageCloudflare,
  type StageImage,
  type StageWorkers,
} from "./stage-api.mjs";
import { applicationNames, prefix, workerName, type Stage } from "./settings.ts";

/** How long a destroy waits before it reads again what an accepted delete left listed. */
export const readBackPauseMs = 20_000;
/** How many more read-backs a destroy makes after its first, all inside its budget. */
export const readBackRetries = 6;

export interface Account {
  readonly accountId: string;
  readonly token: string;
  readonly fetcher?: typeof fetch;
  /** When a destroy's last request must have ended, in epoch milliseconds. */
  readonly deadline?: number;
  readonly now?: () => number;
  readonly wait?: (ms: number) => Promise<void>;
}

export interface Inventory extends StageWorkers {
  /** The stage's registry repositories that still list an entry. */
  readonly images: StageImage[];
}

/** Closed counts only: names are public by design, ids and hosts are not printed. */
export const counts = (resources: Inventory) => ({
  applications: resources.applications.length,
  namespaces: resources.namespaces.length,
  scripts: resources.scripts.length,
  images: resources.images.length,
});

export const empty = (resources: Inventory) =>
  Object.values(counts(resources)).every((count) => count === 0);

/**
 * Whether nothing of the stage runs: no application, Worker or namespace. The stage's own image
 * repository alone is inert; a deploy pushes to that same repository.
 */
export const inert = (resources: Inventory) =>
  resources.applications.length + resources.namespaces.length + resources.scripts.length === 0;

/** The stage's named resources, all present: the Worker and each of its container applications. */
export const deployed = (resources: Inventory, stage: Stage) =>
  resources.scripts.some((row) => row.id === workerName(stage)) &&
  applicationNames(stage).every((name) => resources.applications.some((row) => row.name === name));

/** A destroy that stopped before its read-back finished, with the record it had gathered. */
export class TeardownStopped extends Error {
  readonly record: Readonly<Record<string, unknown>>;
  constructor(cause: unknown, record: Readonly<Record<string, unknown>>) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "TeardownStopped";
    this.record = record;
  }
}

/** A record a stop of the stage caller carries: closed facts only, never an id or a digest. */
export const stopRecord = (error: unknown): unknown =>
  isCloudflareApiError(error) && Object.hasOwn(error, "record")
    ? (error as Error & { record: unknown }).record
    : undefined;

export function scratchAccount(account: Account, stage: Stage) {
  const now = account.now ?? Date.now;
  const wait =
    account.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const api = stageCloudflare({
    accountId: account.accountId,
    token: account.token,
    prefix: prefix(stage),
    ...(account.fetcher ? { fetcher: account.fetcher } : {}),
    ...(account.deadline === undefined ? {} : { deadline: account.deadline, now }),
  });

  /**
   * Everything the stage owns now, read in this run. A repository counts while its list names an
   * entry, unless `settled` says this run's own delete pass left it as the registry keeps it.
   */
  async function inventory(settled: (image: StageImage) => Promise<boolean> = async () => false) {
    const [workers, repositories] = await Promise.all([api.inventory(), api.images()]);
    const images: StageImage[] = [];
    for (const image of repositories)
      if (image.tags.length && !(await settled(image))) images.push(image);
    return { ...workers, images };
  }

  /**
   * Deletes whatever the stage still owns, then reads it back until nothing is left, a delete
   * failed or the budget ends. Whatever it ends with, its record holds closed facts: what it found,
   * the kinds whose delete failed, what each registry delete pass answered and what each read-back
   * counted. A stop before the end throws `TeardownStopped` with the record so far.
   */
  async function destroy() {
    const failedDeletes: string[] = [];
    const stops: unknown[] = [];
    const registryDeletes: unknown[] = [];
    const reads: Array<ReturnType<typeof counts>> = [];
    let found: ReturnType<typeof counts> | undefined;
    let readBackCut = false;
    const record = () => ({ found, failedDeletes, stops, registryDeletes, reads, readBackCut });
    const attempt = async <T>(kind: string, work: () => Promise<T>) => {
      try {
        return await work();
      } catch (error) {
        failedDeletes.push(kind);
        const stopped = stopRecord(error);
        if (stopped !== undefined) stops.push(stopped);
        return undefined;
      }
    };
    try {
      const before = await inventory();
      found = counts(before);
      for (const row of before.applications)
        await attempt("application", () => api.remove("applications", row));
      // Deleting a Worker deletes the Durable Object namespaces it owns.
      for (const row of before.scripts) await attempt("worker", () => api.remove("scripts", row));
      // The digests each repository's delete pass, returned in this run, was refused as kept.
      const keptBy = new Map<string, Set<string>>();
      for (const image of before.images) {
        const removed = await attempt("image", () => api.removeImage(image));
        if (!removed) continue;
        keptBy.set(image.name, new Set(removed.kept.map((entry) => entry.digest)));
        registryDeletes.push(removed.deletes);
      }
      // A repository still listed is settled only when this run's pass returned for it and its
      // read now finds nothing there, or only entries that pass was refused as the registry's own.
      const settled = async (image: StageImage) => {
        const proven = keptBy.get(image.name);
        if (!proven) return false;
        const read = await api.standing(image);
        if (!read.entries.length || read.gone) return true;
        return read.kept?.every((entry) => proven.has(entry.digest)) ?? false;
      };
      for (;;) {
        const after = await inventory(settled);
        reads.push(counts(after));
        if (empty(after)) return { passed: true, record: record() };
        if (failedDeletes.length || reads.length > readBackRetries) break;
        if (
          account.deadline !== undefined &&
          now() + readBackPauseMs + REQUEST_TIMEOUT_MS > account.deadline
        ) {
          readBackCut = true;
          break;
        }
        await wait(readBackPauseMs);
      }
      return { passed: false, record: record() };
    } catch (error) {
      const stopped = stopRecord(error);
      if (stopped !== undefined) stops.push(stopped);
      throw new TeardownStopped(error, { ...record(), readBack: "not-completed" });
    }
  }

  /** The stage Worker's origin on the account's workers.dev subdomain. */
  async function origin() {
    const subdomain = await api.subdomain();
    if (!subdomain || !/^[a-z0-9-]+$/u.test(subdomain)) throw new Error("No workers.dev subdomain");
    const url = new URL("https://workers.dev");
    url.hostname = `${workerName(stage)}.${subdomain}.workers.dev`;
    return url.origin;
  }

  return { inventory, destroy, origin, deadline: account.deadline };
}
export type ScratchAccount = ReturnType<typeof scratchAccount>;
