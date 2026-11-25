import type { Effect } from "effect";

type Failing<F> = F extends (...args: infer P) => Effect.Effect<infer A, unknown, infer R>
  ? (...args: P) => Effect.Effect<A, Error, R>
  : F;

/**
 * An acquisition driver as these tests call it. The SDK types a driver's failures as unknown;
 * every failure a route or Home driver raises is an Error, which the tests then inspect.
 */
export type FailingDriver<D> = { readonly [K in keyof D]: Failing<D[K]> };

export const failing = <D>(driver: D) => driver as FailingDriver<D>;
