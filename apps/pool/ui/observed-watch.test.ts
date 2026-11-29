import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChangeWatch } from "apps/client";
import { observedWatch } from "./observed-watch.ts";

test("the observed watch hands every read argument, options included, to the feed", async () => {
  const seen: unknown[][] = [];
  const current = {
    read: async (...args: unknown[]) => {
      seen.push(args);
      return "body";
    },
    request: () => {},
    stop: () => {},
  } as unknown as ChangeWatch;
  const observed = observedWatch(current, { unconfirmed: () => {}, stopped: () => {} });
  const work = async () => undefined;
  const publish = () => {};
  assert.equal(await observed.read(work, publish, { dataFree: true }), "body");
  assert.deepEqual(seen, [[work, publish, { dataFree: true }]]);
});
