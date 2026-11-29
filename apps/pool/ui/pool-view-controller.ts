import type { ChangeWatch } from "apps/client";
import type { PoolView } from "../contract.ts";
import { productName } from "../deployment.ts";
import type { PoolApi } from "./api.ts";
import { isAnswer } from "./read-answer.ts";
import { retryReason } from "./read-retry.ts";
import { viewReads } from "./view-reads.ts";

const unreachable = `${productName} couldn't reach your pool. Try again.`;
/** Newer data exists but no read of it could be confirmed; the last confirmed view stays. */
export const unconfirmed =
  "Couldn't confirm the latest changes. Showing the last confirmed version.";
export const revokedMessage = "You no longer have access to this pool.";

export interface PoolState {
  readonly view?: PoolView;
  readonly error?: string;
  /** Outcome of the first result this mount applied; a failed one is never measured. */
  readonly first: "pending" | "success" | "failure";
  /** A live read is in flight over the view on screen. */
  readonly updating: boolean;
  readonly revoked?: boolean;
}

export const initialPoolState: PoolState = { first: "pending", updating: false };

/**
 * Only the first read of a mount may take the pool's saved view, so the page paints a labelled
 * saved view before the change stream handshakes; that read never reads the pool's accounts, and
 * any other answer to it is dropped. Every later read is live, runs through the change feed after
 * a handshake, a hint, a server deadline or a person's retry, and is applied once its body is back
 * with the heads read before it; moving heads read it again once they settle (`viewReads`).
 */
export function poolViewController(
  api: PoolApi,
  setState: (update: (previous: PoolState) => PoolState) => void,
) {
  let latest = 0;
  let mounted = false;
  let watch: ChangeWatch | undefined;
  const load = async (fresh: boolean) => {
    const current = watch;
    if (!mounted || (fresh && current === undefined)) return;
    const id = ++latest;
    if (fresh) setState((previous) => (previous.view ? { ...previous, updating: true } : previous));
    if (!fresh) {
      // Only a saved view, so this read never reads the accounts; the live read follows the
      // handshake.
      const retained = await api.view({ saved: true });
      if (!mounted || id !== latest) return;
      // Only a labelled saved view may show before an accepted read.
      if (retained.ok && retained.value.reading?.source === "snapshot")
        setState((previous) => ({
          ...previous,
          view: retained.value,
          first: previous.first === "pending" ? "success" : previous.first,
        }));
      return;
    }
    if (current === undefined) return;
    let result: Awaited<ReturnType<PoolApi["view"]>>;
    try {
      result = await current.read(() => api.view({ fresh: true }));
    } catch (error) {
      if (!mounted || id !== latest) return;
      // Keep the last accepted view, and say it may be behind.
      const reason = retryReason(error);
      // A read parked by hiding resumes after the foreground handshake; nothing failed.
      if (reason === "hidden") {
        setState((previous) => ({ ...previous, updating: false }));
        return;
      }
      setState((previous) => ({
        ...previous,
        updating: false,
        error: reason === "unavailable" ? unreachable : unconfirmed,
      }));
      return;
    }
    // A newer request, revoked access, or leaving the page owns the state now.
    if (!mounted || id !== latest) return;
    setState((previous) => {
      const first =
        previous.first === "pending" ? (result.ok ? "success" : "failure") : previous.first;
      // An error the pool answered (access ended, the pool is gone) takes the view off screen;
      // one that only failed the read keeps the last good view and says so.
      if (!result.ok)
        return isAnswer(result)
          ? { first, error: result.message, updating: false }
          : { ...previous, first, error: result.message, updating: false };
      return { view: result.value, error: undefined, first, updating: false };
    });
  };
  /** Mounts: opens the watch and asks for the saved view; the returned function unmounts. */
  const start = () => {
    mounted = true;
    const current = api.changes().watch({
      ...viewReads,
      refresh: () => load(true),
      revoked: () => {
        latest++;
        setState((previous) => ({
          first: previous.first === "pending" ? "failure" : previous.first,
          error: revokedMessage,
          updating: false,
          revoked: true,
        }));
      },
    });
    watch = current;
    void load(false);
    return () => {
      mounted = false;
      // Bumping it drops any read still in flight.
      latest++;
      watch = undefined;
      current.stop();
    };
  };
  return { load, start };
}

/** What the page shows from the view's state. */
export const poolShown = (state: PoolState) => ({
  view: state.view,
  error: state.error,
  updating: state.updating,
  revoked: state.revoked === true,
  measurable: state.first === "success",
});
