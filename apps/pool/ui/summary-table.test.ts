import assert from "node:assert/strict";
import { test } from "node:test";
import type { UsageSummaryBucket, UsageSummaryGroup } from "../usage-overview-contract.ts";
import { summaryRange } from "./summary-model.ts";
import {
  formatTableShare,
  partialTotalsNote,
  rangeText,
  sparkWindow,
  summaryTable,
  unnamedLabNote,
} from "./summary-table.ts";

const sum = (value: string | null) => ({ sum: value, known: 1, missing: 0 });

function bucket(day: string, requests: number, amount: string | null, priced = requests) {
  return {
    at: `${day}T11:00:00.000Z`,
    end: `${day}T12:00:00.000Z`,
    partial: false,
    requests,
    failed: 0,
    limited: 0,
    details: {
      tokens: {
        input: sum(null),
        output: sum(null),
        cacheRead: sum(null),
        cacheWrite: sum(null),
        reasoning: sum(null),
        total: sum(String(requests * 100)),
      },
      apiEstimate: {
        status: amount === null ? "unavailable" : "available",
        amount,
        currency: "USD",
        pricedRequests: priced,
        excluded: { unknownKind: 0, unknownKindValue: null, unpriced: requests - priced },
        price: null,
      },
    },
  } satisfies UsageSummaryBucket;
}

const group = (provider: string | null, buckets: UsageSummaryBucket[]): UsageSummaryGroup => ({
  provider,
  countsOnly: false,
  buckets,
});

const now = Date.parse("2026-11-28T14:00:00Z");
const bounds = (days: 7 | 30 | 90) => summaryRange({ kind: "days", days }, now);

test("the sparkline shows 12 weeks only when the range holds them, else names the range", () => {
  const ninety = bounds(90);
  const wide = sparkWindow(ninety.from, ninety.to);
  assert.equal(wide.label, "Last 12 weeks");
  assert.equal(wide.days.length, 84);
  assert.equal(wide.days.at(-1), "2026-11-28");
  const thirty = bounds(30);
  const narrow = sparkWindow(thirty.from, thirty.to);
  assert.equal(narrow.label, "Last 30 days");
  assert.equal(narrow.days.length, 30);
});

test("the title names a fixed range by its days and a since-start range by its first day", () => {
  const ninety = bounds(90);
  assert.equal(rangeText(ninety.from, ninety.to), "last 90 days");
  const since = summaryRange({ kind: "since", first: "2026-05-05T08:00:00Z" }, now);
  assert.equal(rangeText(since.from, since.to), "since 5 May");
});

test("a lab the records never named is no row; shares still count it", () => {
  const range = bounds(7);
  const table = summaryTable(
    [
      group("codex", [bucket("2026-11-27", 10, "1")]),
      group("claude", [bucket("2026-11-27", 30, "3")]),
      group(null, [bucket("2026-11-27", 60, null, 0)]),
    ],
    "provider",
    "requests",
    { from: range.from, to: range.to, knownDays: [] },
  );
  assert.deepEqual(
    table.rows.map((row) => [row.key, row.requests, row.share]),
    [
      ["claude", 30, 0.3],
      ["codex", 10, 0.1],
    ],
  );
  assert.equal(table.unnamed?.requests, 60);
  assert.deepEqual(table.rows[0]!.cost, { value: 3, missing: 0 });
  assert.deepEqual(table.rows[0]!.tokens, { value: 3000, missing: 0 });
  assert.equal(
    unnamedLabNote(table.unnamed!, "requests", "60 failed before reaching a lab."),
    "No lab row counts 60 requests. 60 failed before reaching a lab.",
  );
});

test("the model breakdown keeps an unrecorded model as its own row", () => {
  const range = bounds(7);
  const table = summaryTable(
    [{ ...group("codex", [bucket("2026-11-27", 4, "1")]), model: null }],
    "model",
    "cost",
    { from: range.from, to: range.to, knownDays: [] },
  );
  assert.equal(table.unnamed, null);
  assert.deepEqual(
    table.rows.map((row) => row.key),
    [null],
  );
});

test("a sparkline day breaks where it is unknown and reads zero only where proven", () => {
  const range = bounds(7);
  const table = summaryTable(
    [group("codex", [bucket("2026-11-26", 5, "1"), bucket("2026-11-28", 7, "2")])],
    "provider",
    "requests",
    { from: range.from, to: range.to, knownDays: ["2026-11-27"] },
  );
  assert.deepEqual(table.rows[0]!.spark, [null, null, null, null, 5, 0, 7]);
  assert.equal(table.sparkLabel, "Last 7 days");
});

test("a share under one percent keeps a decimal; a whole share has none", () => {
  assert.equal(formatTableShare(0.004), "0.4%");
  assert.equal(formatTableShare(0.413), "41%");
  assert.equal(formatTableShare(0), "0%");
});

test("≥ is explained only when some request lacks a price or token count", () => {
  const range = bounds(7);
  const table = summaryTable(
    [group("codex", [bucket("2026-11-27", 10, "1", 7)])],
    "provider",
    "cost",
    { from: range.from, to: range.to, knownDays: [] },
  );
  assert.equal(
    partialTotalsNote(table.rows),
    "≥ marks a total that leaves out requests: 3 without a price.",
  );
  const priced = summaryTable(
    [group("codex", [bucket("2026-11-27", 10, "1")])],
    "provider",
    "cost",
    { from: range.from, to: range.to, knownDays: [] },
  );
  assert.equal(partialTotalsNote(priced.rows), null);
  const unpriced = summaryTable(
    [group("codex", [bucket("2026-11-27", 10, null, 0)])],
    "provider",
    "cost",
    { from: range.from, to: range.to, knownDays: [] },
  );
  assert.equal(partialTotalsNote(unpriced.rows), null, "a dash needs no ≥ note");
});
