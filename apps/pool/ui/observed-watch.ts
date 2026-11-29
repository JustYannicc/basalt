import { ChangeReadRetry, type ChangeWatch } from "apps/client";

/**
 * A watch that reports a read the feed could not confirm, and its stop. Every argument of a read,
 * its options included, reaches the feed unchanged.
 */
export const observedWatch = (
  current: ChangeWatch,
  on: { readonly unconfirmed: () => void; readonly stopped: () => void },
): ChangeWatch => ({
  ...current,
  async read(work, publish, options) {
    try {
      return await current.read(work, publish, options);
    } catch (error) {
      if (error instanceof ChangeReadRetry && error.reason !== "hidden") on.unconfirmed();
      throw error;
    }
  },
  stop() {
    on.stopped();
    current.stop();
  },
});
