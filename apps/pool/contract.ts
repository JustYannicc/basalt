// The pool control API between the pool app and the pool Worker.
// Base path: `/pool/v1` on the public host.
// Every request carries `Authorization: Bearer <pool token>`.
// Requests made for a person carry `X-Signalbox-Caller: <tools-service user id>`.
// Account changes require the pool owner. Legacy sign-in endpoints refuse acquisition even
// for the owner; provider apps own new connections.

import type { CollectionDiagnostic, CollectionRequest } from "./collection-diagnostic-contract.ts";
export type { CollectionDiagnostic, QuotaFieldPresence } from "./collection-diagnostic-contract.ts";

export const controlBasePath = "/pool/v1";
export const callerHeader = "x-signalbox-caller";

export function isControlPath(pathname: string): boolean {
  return pathname === controlBasePath || pathname.startsWith(`${controlBasePath}/`);
}

/** One provider the pool backend can serve. Ids are the backend's own. */
export interface Provider {
  readonly id: string;
  readonly name: string;
  readonly icons?: readonly import("apps").AppIcon[];
  readonly protocol?: "typesafe-systemone";
  readonly description?: string;
}

/**
 * How a sign-in finishes, read from the backend's response, never from the provider:
 * - `callback`: the provider's page ends on a `localhost` address; the person pastes it back.
 * - `device`: the person approves on the provider's page and the backend finishes by itself.
 */
export type SignInFlow = "callback" | "device";

export interface UsageWindow {
  readonly id: string;
  readonly scope?: { readonly kind: string; readonly id?: string };
  /** The backend's label, such as "5 hours" or "Weekly". */
  readonly label: string;
  /** 0 to 1, or null when the backend doesn't know. */
  readonly remainingRatio: number | null;
  /** ISO time the window resets, or null. */
  readonly resetAt: string | null;
  /** Window length in seconds, or null. */
  readonly windowSeconds: number | null;
  /** ISO time this window was last read, or null; windows of one account can be read at different times. */
  readonly observedAt: string | null;
}

/** `withheld`: the viewer may not read this account, so its state isn't shown to them. */
export type AccountState = "active" | "disabled" | "unavailable" | "error" | "withheld";

/** How current the account's limit reading is: `never` before its first reading. */
export type ReadingFreshness = "fresh" | "stale" | "never";

/** Provider-issued resets the account can use, such as Codex reset credits or Claude reset grants. */
export interface BankedResets {
  readonly available: number;
  /** Absent on older readings, whose reset kind and scope remain unknown. */
  readonly groups?: readonly import("./reset-observation-contract.ts").BankedResetGroup[];
  /** ISO time the next one expires, or null when none expires or the provider doesn't say. */
  readonly nextExpiresAt: string | null;
}

export interface Account {
  readonly id: string;
  /** Exact native selection for presentation only. Null withholds an unproved binding. */
  readonly nativeAccountId?: string | null;
  /** The exact provider app's authorized native view, independent of routing state. */
  readonly nativeView?: import("apps").SelectedAccountView;
  readonly provider: string;
  /** The account's email or the backend's label for it. */
  readonly label: string;
  readonly plan: string | null;
  readonly state: AccountState;
  readonly message: string | null;
  readonly windows: readonly UsageWindow[];
  /** ISO time usage was last read, or null before the first read. */
  readonly observedAt: string | null;
  /** Whether that reading is still current; a stale one keeps its last-known windows. */
  readonly freshness: ReadingFreshness;
  /** Original quota deadline, so a retained view can age without changing its source time. */
  readonly staleAt?: string | null;
  /** True when the last attempt to read limits failed, even if older readings remain. */
  readonly readingFailed: boolean;
  /**
   * A read this load needed failed, so the account is withheld like a refused one, though it may
   * well have room: the host reported this viewer's read of its provider app as failed twice, or
   * the pool couldn't read whose accounts these are. Absent for every refusal.
   */
  readonly viewUnavailable?: true;
  /** A current runtime credential refusal, kept separate from quota exhaustion or routing cooldown. */
  readonly credentialFailure?: "unauthorized" | "unavailable";
  /** Home's last collection outcome, without diagnostic messages or response data. */
  readonly collection?: {
    readonly status: string | null;
    readonly errorCode: string | null;
    readonly lastAttemptAt: string | null;
    readonly diagnostic?: CollectionDiagnostic;
    readonly request?: CollectionRequest;
  };
  /** ISO time the backend reads it again, or null. */
  readonly nextReadAt: string | null;
  /** The soonest reset across all of the account's windows, or null. */
  readonly earliestResetAt: string | null;
  /** Null when the provider reports none or doesn't support them. */
  readonly bankedResets: BankedResets | null;
  readonly usageCredits?: import("./usage-credits-contract.ts").UsageCredits;
  readonly usageRouting?: import("./usage-credits-contract.ts").AccountUsageRouting;
  /**
   * Set by the pool app, not the Worker: the app's Accounts tab holds this subscription, so it's
   * removed there. Accounts added before the tab could connect them have none.
   */
  readonly inAccounts?: boolean;
}

/** Owner-only account observation read. The Worker never returns raw Home detail. */
export interface AccountObservationResponse {
  readonly account: Account;
  readonly observation: import("./account-observation-contract.ts").PoolAccountObservation | null;
}

/** GET /pool */
export interface PoolView {
  readonly usageCreditPolicy?: import("./usage-credits-contract.ts").UsageCreditPolicy;
  readonly isOwner: boolean;
  readonly reading?: {
    readonly source: "snapshot" | "live";
    readonly revalidationFailed: boolean;
    /** Completion of each Home read; canceled or skipped reads are absent. Provider timestamps stay original. */
    readonly readAt: {
      readonly membership: string;
      readonly credentials?: string;
      readonly quota?: string;
    };
  };
  /** Native removal intent is visible to the owner only. `since` bounds retained history. */
  readonly removals?: {
    readonly since: string | null;
    readonly items: readonly {
      readonly account: string;
      readonly actor: string;
      readonly at: string;
    }[];
  };
  readonly providers: readonly Provider[];
  /** Every selected member, including app API keys and the control account. */
  readonly accounts: readonly Account[];
  /** Backend-classified subscription members. Optional for older server replies. */
  readonly subscriptionAccountIds?: readonly string[];
  /**
   * How the caller's own credentials in this pool leave: the first routed one by account label,
   * read from its route gateway. Null when none is routed; absent from servers without routes.
   */
  readonly route?: PoolRouteReading | null;
}

/** A route's reading as the pool shows it. Names appear only in the owner's own view. */
export interface PoolRouteReading {
  readonly state: "active" | "down" | "direct_fallback" | "off" | "needs_login";
  readonly reason: string | null;
  readonly exitName: string | null;
  readonly path: "direct" | "relay" | "unknown";
  readonly relayRegion: string | null;
  /** Milliseconds since the epoch when the state last changed. */
  readonly since: number;
}

/** One request recorded by Home. No client-key secrets or request contents are exposed. */
export interface UsageRecord {
  readonly id: string;
  /** Matches an account id in PoolView. */
  readonly account: string;
  readonly status: string;
  /** ISO timestamp. */
  readonly at: string;
}

/** Owner-only GET /usage?session=<wire X-Session-ID>&key=<Home API-key id>&limit=20&status=success.
 * At least session or key is required. Both filters are exact; neither includes child sessions.
 * The node files a request under `X-Session-ID` only when the request carries no session source it
 * ranks higher (such as a Claude Code session header), so send just `X-Session-ID` to find it here.
 */
export interface UsageResponse {
  readonly records: readonly UsageRecord[];
}

/** Tokens the way Home counts them. `total` is every token, including cached input. */
export interface TokenCounts {
  /** Input sent at the full rate. */
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  /** Output, reasoning included. */
  readonly output: number;
  readonly total: number;
}

/** One slice of usage. `cost` is the API-equivalent price in US dollars; unpriced requests add nothing to it. */
export interface UsageSlice {
  readonly requests: number;
  readonly tokens: TokenCounts;
  readonly cost: number;
  /** Requests whose model had no price, so `cost` leaves them out. */
  readonly unpriced: number;
}

export interface AppUsage extends UsageSlice {
  readonly app: string | null;
  readonly requirement: string | null;
}

export interface ModelUsage extends UsageSlice {
  /** Home's provider id for the account that served it, such as `claude`. */
  readonly provider: string;
  readonly model: string;
}

/** One UTC day, `YYYY-MM-DD`, with its models. */
export interface DayUsage extends UsageSlice {
  readonly day: string;
  readonly models: readonly ModelUsage[];
}

/**
 * A member's optional spending cap on this pool, enforced by the pool backend's spend limits.
 * Calendar weeks, Monday 00:00 UTC. The request that crosses it finishes; the next one is refused.
 */
export interface Cap {
  /** US dollars of API-equivalent cost per week. */
  readonly weekly: number;
  readonly used: number;
  readonly remaining: number;
  /** ISO time it resets. */
  readonly resetAt: string;
}

export interface AccountUsage extends UsageSlice {
  readonly account: string;
}

/** Per member, for the pool's owner only. `member` is the tools-service user id. */
export interface MemberUsage extends UsageSlice {
  readonly apps?: readonly AppUsage[];
  readonly member: string;
  /** Only this member's requests, per model and per UTC day. */
  readonly models: readonly ModelUsage[];
  readonly days: readonly DayUsage[];
  /** Null when no cap is set, which is the default. */
  readonly cap: Cap | null;
}

/**
 * Whether a provider's accounts are enough, from how often they hit their limits in the last 7 days:
 * - `add`: every account was at a limit at once, so requests had nowhere to go;
 * - `remove`: no account hit a limit and the rest always had at least one account's worth left;
 * - `enough`: anything in between;
 * - `unknown`: under a day of readings.
 */
export type AccountsAdvice = "add" | "remove" | "enough" | "unknown";
export interface AccountsNeeded {
  readonly provider: string;
  readonly advice: AccountsAdvice;
  readonly accounts: number;
  /** Separate times an account reached a limit, over the period read. */
  readonly limitHits: number;
  /** Share of readings with every account at a limit, 0 to 1. */
  readonly exhausted: number;
  /** Hours of readings behind the advice. */
  readonly hoursRead: number;
}

/** The usage views cover this many days, the most a summary can ask for. */
export const usageDays = 30;

/**
 * GET /usage/summary?days=30 (1 to 30). The owner sees the whole pool, per member and the accounts
 * needed. Anyone else sees only their own usage on this pool and their own cap; `members` and
 * `accountsNeeded` are absent, never empty placeholders. Days with no usage are left out.
 */
export interface UsageSummary {
  readonly scope: "pool" | "you";
  readonly apps?: readonly AppUsage[];
  /** ISO start, inclusive, and end, exclusive. */
  readonly from: string;
  readonly to: string;
  readonly total: UsageSlice;
  readonly models: readonly ModelUsage[];
  readonly days: readonly DayUsage[];
  readonly members?: readonly MemberUsage[];
  /**
   * Per account in this pool (`account` matches `Account.id`). The owner gets everyone's requests;
   * anyone else only their own, split by the account that served them.
   */
  readonly accounts: readonly AccountUsage[];
  readonly accountsNeeded?: readonly AccountsNeeded[];
  /** The caller's own cap on this pool; always null for the owner. */
  readonly cap: Cap | null;
  /** ISO time the pool last read Home's records, or null before the first read. */
  readonly readAt: string | null;
}

export const maxWeeklyCap = 100_000;

/** Whole cents, more than nothing and at most `maxWeeklyCap` US dollars a week. */
export function isWeeklyCap(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= maxWeeklyCap &&
    Math.round(value * 100) / 100 === value
  );
}

/** POST /sign-ins `{ provider }` */
export interface SignInStarted {
  /** Opaque, signed. Pass it back to the other sign-in calls. */
  readonly session: string;
  readonly provider: string;
  readonly flow: SignInFlow;
  /** The provider's sign-in or approval page. */
  readonly url: string;
  /** Shown to the person for device sign-ins that need a typed code. */
  readonly userCode: string | null;
  /** ISO time the backend forgets this sign-in. */
  readonly expiresAt: string;
}

/**
 * POST /sign-ins/callback `{ session, redirectUrl }` and GET /sign-ins/status?session=.
 * `connected` carries the account added to this pool.
 */
export type SignInStatus =
  | { readonly status: "waiting" }
  | { readonly status: "connected"; readonly accountId: string | null }
  | { readonly status: "failed"; readonly message: string };

/** DELETE /sign-ins?session= cancels. */

/** POST /login-files with the login file's JSON object as the body. */
export interface LoginFileAdded {
  readonly accountId: string;
}

/** DELETE /accounts/:id removes an account from this pool and the backend. */

/** Owner-only GET /accounts/:id/export?provider=claude|codex.
 * Uses the existing signed pool token and owner caller header, including for opaque native app ids.
 * The exact account must belong to that pool and match the provider. Returns the unmodified Home
 * login-file JSON object, with no Result wrapper and Cache-Control: no-store. Maximum 1 MiB.
 * Bad selectors return 400 invalid_query; absent/wrong-pool/wrong-provider accounts return 404
 * not_found. Invalid auth returns 401 unauthorized or 403 not_owner; backend failures return
 * sanitized 503 backend_unavailable. The route neither imports nor refreshes subscriptions.
 * The protected Actions exporter owns dedicated-account confirmation and repository secret writes.
 * This is a direct control endpoint, not a tool exposed by the installed pool app.
 */

export type ControlErrorCode =
  | "ProviderAppConnectionRequired"
  | "unauthorized"
  | "not_owner"
  /** The caller may not read this account, or a read that would show they may failed. */
  | "not_readable"
  | "unknown_provider"
  | "invalid_query"
  | "invalid_session"
  | "invalid_callback"
  | "invalid_login_file"
  | "not_found"
  | "backend_unavailable"
  | "history_timeout"
  | "history_too_large"
  | "bulk_import_not_provisioned"
  | "busy"
  | "route_unsupported";

export interface ControlError {
  readonly error: ControlErrorCode;
  readonly message: string;
}

/** Old deployed pool apps receive a safe refusal, without a host account or credential reference. */
export interface ProviderAppConnectionRequired extends ControlError {
  readonly error: "ProviderAppConnectionRequired";
  readonly app: string;
  readonly requirement: "subscriptions";
  readonly destination: { readonly kind: "unavailable"; readonly reason: string };
}
