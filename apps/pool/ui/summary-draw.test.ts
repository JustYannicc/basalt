import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolApi } from "./api.ts";
import {
  capacityAnswered,
  noParts,
  personalAnswered,
  summaryAnswered,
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
const figures = {
  ok: true,
  value: {
    from: bounds.from,
    to: bounds.to,
    requestsByHour: [],
    homeCapture: { completeHours: [], capturedAt: null },
  },
} as never;
const refusal = { ok: false, error: "unauthorized", message: "Managers only" } as const;
const error = (code: string, message = "m") => ({ ok: false, error: code, message }) as never;
const manager = (parts: SummaryParts, members = "1") =>
  capacityAnswered(
    summaryAnswered(parts, { query, bounds, summary: figures, version: version(members) }),
    { query, value: capacity, version: version(members) },
  );
const capacityError = (parts: SummaryParts, code: string, message?: string) =>
  capacityAnswered(parts, { query, value: error(code, message), version: version("1") });

test("a unit whose read did not land says so though the usage beside it is an error the pool answered", () => {
  let parts = capacityAnswered(noParts, { query, value: capacity, version: version("1") });
  const gone = error("not_found");
  parts = summaryAnswered(parts, { query, bounds, summary: gone, version: version("1") });
  parts = unread(parts, "capacity");
  const shown = summaryShown(query, parts, undefined);
  assert.equal(shown.state?.summary, gone, "the pool's answer is drawn");
  assert.equal(shown.state?.capacity?.ok, true, "the capacity drawn before stays");
  assert.notEqual(shown.failed, undefined, "and is marked as not confirmed");
});

test("an error that only fails a read keeps the figures drawn and says so in its own words", () => {
  const shown = summaryShown(
    query,
    capacityError(manager(noParts), "backend_unavailable", "Down"),
    undefined,
  );
  assert.equal(shown.state?.capacity?.ok, true);
  assert.equal(shown.failed, "Down");
});

test("an error that answers a read takes the figures off the page, a code this bundle does not know included", () => {
  for (const code of ["unauthorized", "not_found", "released_after_this_tab_loaded"]) {
    const shown = summaryShown(query, capacityError(manager(noParts), code), undefined);
    assert.equal(shown.state?.capacity?.ok, false, code);
    assert.equal(shown.failed, undefined, `${code}: the answer is drawn, not a failed read`);
  }
});

test("an answer clears the failure it follows", () => {
  const failing = capacityError(manager(noParts), "backend_unavailable", "Down");
  const answered = capacityAnswered(failing, { query, value: capacity, version: version("1") });
  assert.equal(summaryShown(query, answered, undefined).failed, undefined);
});

test("a summary that could not be read says capacity could not be read either", () => {
  const shown = summaryShown(query, unread(noParts, "summary"), undefined);
  assert.equal(shown.state?.summary?.ok, false);
  assert.equal(shown.state?.capacity?.ok, false, "no capacity read will follow it");
});

test("a demoted manager sees their own usage at once and never the pool-wide figures again", () => {
  let parts = manager(noParts);
  parts = summaryAnswered(parts, { query, bounds, summary: refusal, version: version("2") });
  let shown = summaryShown(query, parts, undefined);
  assert.equal(shown.member, true, "the member page, before their own usage is read");
  assert.equal(shown.state?.personal, undefined, "their own usage on its skeleton");
  assert.equal(shown.state?.capacity, undefined, "and no capacity");
  // Their own usage fails or does not land: still never the manager page.
  for (const parted of [
    unread(parts, "personal"),
    personalAnswered(parts, { query, value: error("backend_unavailable"), version: version("2") }),
  ]) {
    shown = summaryShown(query, parted, undefined);
    assert.equal(shown.member, true);
    assert.equal(shown.state?.personal?.ok, false, "their own usage says it could not be read");
  }
});

test("a promoted member sees the manager page at once and never their old own usage again", () => {
  let parts = summaryAnswered(noParts, { query, bounds, summary: refusal, version: version("1") });
  parts = personalAnswered(parts, {
    query,
    value: { ok: true, value: {} } as never,
    version: version("1"),
  });
  parts = summaryAnswered(parts, { query, bounds, summary: figures, version: version("2") });
  const shown = summaryShown(query, parts, undefined);
  assert.equal(shown.member, false);
  assert.equal(shown.state?.personal, undefined);
  // A late own-usage answer from before the promotion is not drawn.
  const late = personalAnswered(parts, {
    query,
    value: { ok: true, value: {} } as never,
    version: version("1"),
  });
  assert.equal(summaryShown(query, late, undefined).member, false);
});

test("capacity for another range is never drawn beside this one", () => {
  const other: SummaryQuery = { ...query, key: "days:30" };
  let parts = summaryAnswered(noParts, { query, bounds, summary: figures, version: version("1") });
  parts = capacityAnswered(parts, { query: other, value: capacity, version: version("1") });
  assert.equal(summaryShown(query, parts, undefined).state?.capacity, undefined);
});
