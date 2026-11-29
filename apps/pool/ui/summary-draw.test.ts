import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolApi } from "./api.ts";
import {
  noParts,
  received,
  summaryShown,
  unread,
  type SummaryParts,
  type SummaryQuery,
} from "./summary-draw.ts";

const version = (membership: string) =>
  [`membership:*=${membership}`, "pool-usage:app_a=4", "session:*=1"].join("\n");
const query: SummaryQuery = { api: {} as PoolApi, key: "days:7", by: "provider" };
const bounds = { from: "2026-11-22", to: "2026-11-29", days: 7, bounded: false } as const;
const capacity = { ok: true, value: { to: 0, points: [] } } as never;
const summary = {
  ok: true,
  value: {
    from: bounds.from,
    to: bounds.to,
    requestsByHour: [],
    homeCapture: { completeHours: [], capturedAt: null },
  },
} as never;
const error = (code: string, message = "m") => ({ ok: false, error: code, message }) as never;
const drawn = (parts: SummaryParts) =>
  received(
    received(parts, "summary", { query, bounds, value: summary, version: version("1") }),
    "capacity",
    {
      query,
      bounds,
      value: capacity,
      version: version("1"),
    },
  );
const capacityError = (parts: SummaryParts, code: string, message?: string) =>
  received(parts, "capacity", {
    query,
    bounds,
    value: error(code, message),
    version: version("1"),
  });

test("a part whose read did not land says so though the usage beside it is an error the pool answered", () => {
  let parts = received(noParts, "capacity", {
    query,
    bounds,
    value: capacity,
    version: version("1"),
  });
  const gone = error("not_found");
  parts = received(parts, "summary", { query, bounds, value: gone, version: version("1") });
  parts = unread(parts, "capacity");
  const shown = summaryShown(query, parts, undefined);
  assert.equal(shown.state?.summary, gone, "the pool's answer is drawn");
  assert.equal(shown.state?.capacity?.ok, true, "the capacity drawn before stays");
  assert.notEqual(shown.failed, undefined, "and is marked as not confirmed");
});

test("an error that only fails a read keeps the figures drawn and says so in its own words", () => {
  const shown = summaryShown(
    query,
    capacityError(drawn(noParts), "backend_unavailable", "Down"),
    undefined,
  );
  assert.equal(shown.state?.capacity?.ok, true);
  assert.equal(shown.failed, "Down");
});

test("an error that answers a read takes the figures off the page, a code this bundle does not know included", () => {
  for (const code of ["unauthorized", "not_found", "released_after_this_tab_loaded"]) {
    const shown = summaryShown(query, capacityError(drawn(noParts), code), undefined);
    assert.equal(shown.state?.capacity?.ok, false, code);
    assert.equal(shown.failed, undefined, `${code}: the answer is drawn, not a failed read`);
  }
});
