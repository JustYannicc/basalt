import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolApi } from "./api.ts";
import { answered, noParts, summaryShown, unread, type SummaryQuery } from "./summary-draw.ts";

const version = (membership: string) =>
  [`membership:*=${membership}`, "pool-usage:app_a=4", "session:*=1"].join("\n");
const query: SummaryQuery = { api: {} as PoolApi, key: "days:7", by: "provider" };
const bounds = { from: "2026-11-22", to: "2026-11-29", days: 7, bounded: false } as const;
const capacity = { ok: true, value: { to: 0, points: [] } } as const;

test("a part whose read did not land says so though the usage beside it is an error the pool answered", () => {
  const summaryError = { ok: false, error: "backend_unavailable", message: "Down" } as const;
  let parts = answered(noParts, "capacity", {
    query,
    bounds,
    value: capacity as never,
    version: version("1"),
  });
  parts = answered(parts, "summary", { query, bounds, value: summaryError, version: version("1") });
  parts = unread(parts, "capacity");
  const shown = summaryShown(query, parts, undefined);
  assert.equal(shown.state?.summary, summaryError, "the pool's answer is drawn");
  assert.equal(shown.state?.capacity?.ok, true, "the capacity drawn before stays");
  assert.notEqual(shown.failed, undefined, "and is marked as not confirmed");
});
