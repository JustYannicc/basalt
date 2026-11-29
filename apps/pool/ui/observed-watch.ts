import type { ChangeWatch } from "apps/client";

/**
 * A watch that reports each failed read and its stop. Every argument of a read, its options
 * included, reaches the feed unchanged, and the failure is rethrown.
 */
export const observedWatch = (
  current: ChangeWatch,
  on: { readonly failed: (error: unknown) => void; readonly stopped: () => void },
): ChangeWatch => ({
  ...current,
  async read(work, publish, options) {
    try {
      return await current.read(work, publish, options);
    } catch (error) {
      on.failed(error);
      throw error;
    }
  },
  stop() {
    on.stopped();
    current.stop();
  },
});
