import { Schema } from "effect";
import type { PlanAllowanceCatalog } from "apps";
import type { ComputerStorage } from "../computer-registry.ts";
import { digest } from "../backend-users.ts";
import {
  allowanceKey,
  datasetUrl,
  dayMs,
  markContradictions,
  seedCatalog,
  type PlanAllowance,
} from "./data.ts";
import { datasetAllowances } from "./dataset.ts";
import { vendorAllowances, vendorSources, type VendorSourceId } from "./vendors.ts";

const stateKey = "pool-plan-allowances-v1";
const expiryAlertKey = "pool-plan-allowances-expiry-alert-v1";
export const expiryAlertLead = 7 * dayMs;
export interface ExpiringAllowance {
  vendor: string;
  plan: string;
  windowSeconds: number;
  expiresAt: number;
}
const retryMs = 30 * 60_000;
/** What the report's sender says Sentry answered; a refusal may carry Sentry's own wait. */
interface ReportDelivery {
  readonly delivered: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;
}
/** The UTC day a report was delivered, or a refused one: since when, Sentry's last status, next try. */
const ExpiryAlert = Schema.Union([
  Schema.Number,
  Schema.Struct({
    refusedSince: Schema.Number,
    status: Schema.optional(Schema.Number),
    nextAttemptAt: Schema.Number,
  }),
]);
const isExpiryAlert = Schema.is(ExpiryAlert);
interface SourceState {
  at: number;
  nextAttemptAt: number;
  hash: string | null;
  state: "checked" | "changed" | "unavailable";
  entries: readonly PlanAllowance[];
  /**
   * The rows this source last stated, kept through a refused fetch or an answer that does not
   * parse. Read to tell whether a row that arrives already expired is a value the source already
   * held, so one bad answer does not end it, and to give that value back its revision. A good
   * answer replaces it.
   */
  held?: readonly PlanAllowance[];
}
interface State {
  nextAttemptAt: number;
  sources: Record<string, SourceState>;
}

async function publicSource(fetcher: typeof fetch, url: string): Promise<string> {
  const response = await fetcher(url, {
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
    headers: { accept: "application/json, text/plain, text/html" },
  });
  if (!response.ok || !response.body) throw new Error("Allowance source unavailable");
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 1_048_576) throw new Error("Allowance source too large");
      parts.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const joined = new Uint8Array(bytes);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return new TextDecoder().decode(joined);
}

/** One persisted daily source refresh serves every pool; failed fetches never renew a value's age. */
export class PlanAllowances {
  private running?: Promise<void>;
  private storage: ComputerStorage;
  private fetcher: typeof fetch;
  private now: () => number;
  private seed: PlanAllowanceCatalog;
  constructor(
    storage: ComputerStorage,
    options: { fetch?: typeof fetch; now?: () => number; seed?: PlanAllowanceCatalog } = {},
  ) {
    this.storage = storage;
    this.fetcher = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.seed = options.seed ?? seedCatalog;
  }
  refresh(): Promise<void> {
    this.running ??= this.update().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }
  private async update(): Promise<void> {
    const now = this.now();
    const state = (await this.storage.get<State>(stateKey)) ?? { nextAttemptAt: 0, sources: {} };
    if (state.nextAttemptAt > now && state.nextAttemptAt <= now + dayMs) return;
    state.nextAttemptAt = now + retryMs;
    await this.storage.put(stateKey, state);
    const jobs: [string, readonly string[], (bodies: readonly string[]) => PlanAllowance[]][] = [
      ["dataset", [datasetUrl], (bodies) => datasetAllowances(JSON.parse(bodies[0]!), now)],
      ...Object.entries(vendorSources).map(
        ([id, urls]) =>
          [
            id,
            urls,
            (bodies: readonly string[]) => vendorAllowances(id as VendorSourceId, bodies, now),
          ] as [string, readonly string[], (bodies: readonly string[]) => PlanAllowance[]],
      ),
    ];
    // Mirrors the shared resolver's order: source kind, then the newest check. A refreshed value
    // the same size as the row deciding its plan keeps that row's revision, so the plan's revision
    // survives whichever source ages out, takes over, or comes back.
    const rank = {
      "account-absolute": 0,
      "account-calibration": 1,
      dataset: 2,
      vendor: 3,
      policy: 4,
      reference: 5,
      unknown: 6,
    };
    const deciding = new Map<string, PlanAllowance>();
    for (const entry of Object.values(state.sources).flatMap((source) => source.entries)) {
      if (
        entry.verification === "unknown" ||
        entry.checkedAt === null ||
        entry.checkedAt > now ||
        entry.expiresAt === null ||
        entry.expiresAt <= now
      )
        continue;
      const known = deciding.get(allowanceKey(entry));
      if (
        !known ||
        rank[entry.kind] < rank[known.kind] ||
        (rank[entry.kind] === rank[known.kind] && entry.checkedAt > known.checkedAt!)
      )
        deciding.set(allowanceKey(entry), entry);
    }
    const sameSize = (a: PlanAllowance, b: PlanAllowance) =>
      allowanceKey(a) === allowanceKey(b) &&
      a.full === b.full &&
      a.unit.id === b.unit.id &&
      Boolean(a.unlimited) === Boolean(b.unlimited);
    const sameValue = (a: PlanAllowance, b: PlanAllowance) =>
      sameSize(a, b) && a.verification === b.verification;
    const decidedBy = (entry: PlanAllowance) => {
      const decider = deciding.get(allowanceKey(entry));
      return decider && sameSize(decider, entry) ? decider.revision : undefined;
    };
    await Promise.all(
      jobs.map(async ([id, urls, parse]) => {
        const previous = state.sources[id];
        if (previous && previous.nextAttemptAt > now && previous.nextAttemptAt <= now + dayMs)
          return;
        // Without stored state the source's seed rows stand in for what it last stated.
        const old = previous?.entries ?? this.seed.entries.filter((entry) => entry.sourceId === id);
        const lastHeld = previous?.held ?? old.filter((entry) => entry.verification !== "unknown");
        let bodies: string[];
        try {
          bodies = await Promise.all(urls.map((url) => publicSource(this.fetcher, url)));
        } catch {
          state.sources[id] = {
            at: now,
            nextAttemptAt: now + retryMs,
            hash: previous?.hash ?? null,
            state: "unavailable",
            entries: previous?.entries ?? [],
            held: lastHeld,
          };
          return;
        }
        const hash = await digest(JSON.stringify(bodies));
        const revoked = (entry: PlanAllowance): PlanAllowance => ({
          ...entry,
          full: null,
          verification: "unknown",
          contradicted: false,
          fetchedAt: now,
          detail: "The source changed or no longer confirms this allowance; sized as one account",
        });
        try {
          const entries = await Promise.all(
            parse(bodies).map(async (entry) => ({
              ...entry,
              sourceId: id,
              // The deciding row's revision first; then the same value's revision from this source's
              // rows or what it last stated; then a key this source never stated keeps the seed's
              // revision for the same value, whichever source the seed row came from.
              revision:
                decidedBy(entry) ??
                [
                  ...old,
                  ...lastHeld,
                  ...this.seed.entries.filter(
                    (value) => !old.some((known) => allowanceKey(known) === allowanceKey(value)),
                  ),
                ].find((value) => sameValue(value, entry))?.revision ??
                `allowance-v1:${await digest(
                  JSON.stringify([
                    entry.vendor,
                    entry.plan,
                    entry.windowSeconds,
                    entry.full,
                    entry.unit.id,
                    entry.verification,
                    entry.unlimited ?? false,
                  ]),
                )}`,
            })),
          );
          // A row that arrives already expired is kept only as the value this source already held:
          // seen for the first time, renamed or changed, it was never live here and decides nothing.
          const held = (entry: PlanAllowance) =>
            [...old, ...lastHeld].some(
              (known) => known.verification !== "unknown" && sameValue(known, entry),
            );
          const stated = entries.filter(
            (entry) => entry.expiresAt === null || entry.expiresAt > now || held(entry),
          );
          const keys = new Set(stated.map(allowanceKey));
          const removed = old.filter((entry) => !keys.has(allowanceKey(entry))).map(revoked);
          state.sources[id] = {
            at: now,
            nextAttemptAt: now + dayMs,
            hash,
            state: previous?.hash && previous.hash !== hash ? "changed" : "checked",
            entries: [...stated, ...removed],
            held: stated.filter((entry) => entry.verification !== "unknown"),
          };
        } catch {
          state.sources[id] = {
            at: now,
            nextAttemptAt: now + retryMs,
            hash,
            state: "changed",
            entries: old.map(revoked),
            held: lastHeld,
          };
        }
      }),
    );
    state.nextAttemptAt = Math.min(
      ...Object.values(state.sources).map((source) => source.nextAttemptAt),
    );
    await this.storage.put(stateKey, state);
  }
  async read(): Promise<PlanAllowanceCatalog> {
    const state = await this.storage.get<State>(stateKey);
    const refreshed = Object.values(state?.sources ?? {}).flatMap((source) => source.entries);
    // A source's later revocation also ends a seed row for that key from another source.
    const revoked = (entry: PlanAllowance) =>
      refreshed.some(
        (value) =>
          value.verification === "unknown" &&
          allowanceKey(value) === allowanceKey(entry) &&
          (value.fetchedAt ?? 0) > (entry.fetchedAt ?? 0),
      );
    const entries = [
      ...this.seed.entries.filter((entry) => {
        const id = entry.sourceId;
        return (
          (!id || !state?.sources[id] || state.sources[id]!.state === "unavailable") &&
          !revoked(entry)
        );
      }),
      ...refreshed,
    ];
    return { entries: markContradictions(entries, this.now()) };
  }
  /**
   * Reports plans whose last usable row expires within the lead, or expired less than a day ago,
   * at most once per UTC day, so a source that stopped re-checking is fixed before its value goes
   * stale. The day counts only once the report was delivered. A refused report waits for Sentry's
   * own retry time, or the registry's retry cadence, so neither the send nor this read repeats on
   * every upkeep pass.
   */
  async reportExpiring(
    report: (rows: readonly ExpiringAllowance[]) => Promise<ReportDelivery>,
    lead = expiryAlertLead,
  ): Promise<void> {
    const now = this.now();
    const day = Math.floor(now / dayMs);
    const alert = await this.expiryAlert();
    if (alert === day || (typeof alert === "object" && alert.nextAttemptAt > now)) return;
    const latest = new Map<string, PlanAllowance>();
    for (const entry of (await this.read()).entries) {
      if (entry.verification === "unknown" || entry.contradicted || entry.expiresAt === null)
        continue;
      const known = latest.get(allowanceKey(entry));
      if (!known || entry.expiresAt > known.expiresAt!) latest.set(allowanceKey(entry), entry);
    }
    // Named while it nears its expiry and for a day after it, then no longer: a kept, expired
    // value is not named every day for ever.
    const rows = [...latest.values()]
      .filter((entry) => entry.expiresAt! - now <= lead && now - entry.expiresAt! < dayMs)
      .map(({ vendor, plan, windowSeconds, expiresAt }) => ({
        vendor,
        plan,
        windowSeconds,
        expiresAt: expiresAt!,
      }));
    const delivery: ReportDelivery = rows.length === 0 ? { delivered: true } : await report(rows);
    await this.storage.put(
      expiryAlertKey,
      delivery.delivered
        ? day
        : {
            refusedSince: typeof alert === "object" ? alert.refusedSince : now,
            ...(delivery.status !== undefined ? { status: delivery.status } : {}),
            nextAttemptAt: now + Math.max(delivery.retryAfterMs ?? 0, retryMs),
          },
    );
  }
  /** While Sentry refuses the expiry report: since when, and its last status. */
  async alertDelivery() {
    const alert = await this.expiryAlert();
    if (typeof alert !== "object") return undefined;
    return {
      refusedSince: alert.refusedSince,
      ...(alert.status !== undefined ? { lastStatus: alert.status } : {}),
    };
  }
  private async expiryAlert() {
    const value = await this.storage.get<unknown>(expiryAlertKey);
    return isExpiryAlert(value) ? value : undefined;
  }
  async status(): Promise<State | undefined> {
    return this.storage.get<State>(stateKey);
  }
}
