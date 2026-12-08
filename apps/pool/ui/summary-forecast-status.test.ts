import assert from "node:assert/strict";
import { test } from "node:test";
import type { UsageForecast, UsageMiss } from "../usage-forecast-contract.ts";
import {
  confidenceChip,
  forecastSentence,
  learningSentence,
  methodNote,
  missSentence,
  projectionLines,
  weekBars,
  weekSpan,
} from "./summary-forecast-status.ts";

const miss = (week: string, predicted: number, actual: number): UsageMiss => ({
  week,
  predicted,
  actual,
  error: actual - predicted,
  share: actual > 0 ? Math.abs(actual - predicted) / actual : actual === predicted ? 0 : null,
});

const projection = (
  from: string,
  through: string,
  actual: number | null,
  median: number | null,
  low: number | null = null,
  high: number | null = null,
) => ({ from, through, actual, median, low, high });

const available = (
  misses: UsageMiss[],
  confidence: "Low" | "Medium" | "High" = "Medium",
): Extract<UsageForecast, { status: "available" }> => ({
  status: "available",
  calculatedAt: "2026-11-28T14:00:00.000Z",
  timezone: "Europe/Zurich",
  method: "Median of the last 4 full weeks, shaped by day of week",
  confidence,
  coverage: { basis: "recorded-total", excludedRequests: 0 },
  interval: 0.8,
  comparableWeeks: 6,
  trainingWeeks: ["2026-10-26", "2026-11-02", "2026-11-09", "2026-11-16"],
  misses,
  thisWeek: projection("2026-11-23", "2026-11-30", 3900, 13_000, 10_200, 15_800),
  nextWeek: projection("2026-11-30", "2026-12-07", 0, 12_000, 9400, 14_600),
  month: projection("2026-11-01", "2026-12-01", 18_300, 50_700, 42_100, 59_300),
  daily: [],
});

test("the miss sentence reads the last 2 held-out weeks in order", () => {
  assert.equal(
    missSentence([
      miss("2026-11-02", 100, 50),
      miss("2026-11-09", 100, 125),
      miss("2026-11-16", 100, 82),
    ]),
    "On the last 2 weeks this method was off by 20% and 22%.",
  );
  assert.equal(
    missSentence([miss("2026-11-16", 100, 80)]),
    "On the last week this method was off by 25%.",
  );
  assert.equal(missSentence([]), "It hasn't been checked against a past week yet.");
});

test("a week under a tenth of its prediction is near empty, never a huge percentage", () => {
  // 9 against 100 would read "off by 1011%"; 10 against 100 is still a percentage (900%).
  assert.equal(
    missSentence([miss("2026-11-09", 100, 9), miss("2026-11-16", 100, 80)]),
    "On the last 2 weeks this method missed a near-empty week and was off by 25%.",
  );
  assert.equal(
    missSentence([miss("2026-11-09", 100, 10), miss("2026-11-16", 100, 80)]),
    "On the last 2 weeks this method was off by 900% and 25%.",
  );
  assert.equal(
    missSentence([miss("2026-11-09", 100, 0), miss("2026-11-16", 100, 1)]),
    "On the last 2 weeks this method missed two near-empty weeks.",
  );
});

test("the chip speaks the mock's words for every state", () => {
  assert.deepEqual(confidenceChip(available([], "Medium")), {
    label: "Medium confidence",
    tone: "ok",
  });
  assert.deepEqual(confidenceChip(available([], "Low")), { label: "Low confidence", tone: "warn" });
  const base = { status: "unavailable", comparableWeeks: 0, calculatedAt: "" } as const;
  assert.deepEqual(confidenceChip({ ...base, reason: "insufficient-use" }), {
    label: "Not enough use",
    tone: "unknown",
  });
  assert.deepEqual(confidenceChip({ ...base, reason: "insufficient-history" }), {
    label: "Learning",
    tone: "unknown",
  });
  assert.equal(confidenceChip(undefined), null);
});

test("learning says how many more full weeks its own gaps need", () => {
  const learning = (week: string) =>
    ({
      status: "unavailable",
      reason: "insufficient-history",
      comparableWeeks: 1,
      // Saturday 28 Nov: the training weeks are 26 Oct to 16 Nov.
      calculatedAt: "2026-11-28T14:00:00.000Z",
      historyGaps: [
        { week: "2026-10-26", missingDays: ["2026-10-26"], unknownDays: [] },
        { week, missingDays: ["2026-11-02", "2026-11-03"], unknownDays: ["2026-11-04"] },
      ],
    }) as const;
  // The window must start after 2 Nov: 9 Nov to 30 Nov, complete on Monday 7 Dec.
  assert.equal(
    learningSentence(learning("2026-11-02"), "cost"),
    "Needs 2 more full weeks of records: it learns from the last 4 full weeks, and the week of 2 Nov has 2 days with no records and 1 day with unknown cost.",
  );
  assert.match(learningSentence(learning("2026-11-16"), "tokens"), /^Needs 4 more full weeks/);
});

test("the row sentence adds the total's scope only on All labs", () => {
  const forecast = available([miss("2026-11-09", 100, 120), miss("2026-11-16", 100, 78)]);
  assert.equal(
    forecastSentence(forecast, "cost", "all"),
    "Your total, every lab and account included. On the last 2 weeks this method was off by 17% and 28%.",
  );
  assert.equal(forecastSentence(undefined, "cost", "all", "Withheld."), "Withheld.");
  assert.equal(
    forecastSentence(
      { status: "unavailable", reason: "insufficient-use", comparableWeeks: 0, calculatedAt: "" },
      "cost",
      "lab",
    ),
    "Too little use in the last 30 days. Nothing to forecast.",
  );
});

test("a projection leaves out what the producer withheld", () => {
  const forecast = available([]);
  assert.deepEqual(projectionLines(forecast.thisWeek, "cost"), {
    value: "~$13.0k",
    detail: "$10.2k – $15.8k · $3.9k so far",
  });
  assert.deepEqual(projectionLines(projection("a", "b", 0, 12, null, null), "requests"), {
    value: "~12",
    detail: "",
  });
  assert.deepEqual(projectionLines(projection("a", "b", null, null), "cost"), {
    value: "—",
    detail: "a day so far is unpriced",
  });
  // A withheld total names the real cause: today still being recorded, or an unproven day.
  const week = projection("2026-11-23", "2026-11-30", null, null);
  assert.deepEqual(
    projectionLines(week, "cost", { gapDays: ["2026-11-26"], today: "2026-11-26" }),
    { value: "—", detail: "shows once today is fully recorded" },
  );
  assert.deepEqual(
    projectionLines(week, "cost", { gapDays: ["2026-11-24", "2026-11-01"], today: "2026-11-26" }),
    { value: "—", detail: "1 day in it isn't fully recorded" },
  );
  // A forecast made as of today's start never waits on today, so today is never the reason given.
  const startOfToday = { asOf: "2026-11-25T23:00:00.000Z", to: "2026-11-26T09:41:00.000Z" };
  assert.deepEqual(
    projectionLines(week, "cost", {
      gapDays: ["2026-11-26"],
      today: "2026-11-26",
      ...startOfToday,
    }),
    { value: "—", detail: "a day so far is unpriced" },
  );
  assert.deepEqual(
    projectionLines(week, "cost", {
      gapDays: ["2026-11-24", "2026-11-26"],
      today: "2026-11-26",
      ...startOfToday,
    }),
    { value: "—", detail: "1 day in it isn't fully recorded" },
  );
  // A forecast made as of today's start says how far its "so far" reaches, so it never looks final.
  const asOfStart = projection("2026-11-23", "2026-11-30", 3900, 13000, 10200, 15800);
  assert.deepEqual(
    projectionLines(asOfStart, "cost", {
      gapDays: [],
      today: "2026-11-26",
      asOf: "2026-11-25T23:00:00.000Z",
      to: "2026-11-26T09:41:00.000Z",
    }),
    { value: "~$13.0k", detail: "$10.2k – $15.8k · $3.9k so far, to 25 Nov" },
  );
  assert.deepEqual(
    projectionLines(asOfStart, "cost", {
      gapDays: [],
      today: "2026-11-26",
      asOf: "2026-11-26T09:41:00.000Z",
      to: "2026-11-26T09:41:00.000Z",
    }),
    { value: "~$13.0k", detail: "$10.2k – $15.8k · $3.9k so far" },
  );
  assert.deepEqual(projectionLines(week, "tokens", { gapDays: [], today: "2026-11-26" }), {
    value: "—",
    detail: "a day so far has no token counts",
  });
});

test("a week span names its month once", () => {
  assert.equal(weekSpan("2026-11-23", "2026-11-30"), "23–29 Nov");
  assert.equal(weekSpan("2026-11-30", "2026-12-07"), "30 Nov – 6 Dec");
});

test("week bars start at the first back-tested week and leave skipped weeks empty", () => {
  const { bars, max } = weekBars(
    available([miss("2026-10-26", 10, 12), miss("2026-11-09", 10, 9), miss("2026-11-16", 10, 11)]),
  );
  assert.deepEqual(bars, [
    { week: "2026-10-26", value: 12, training: true },
    { week: "2026-11-02", value: null, training: true },
    { week: "2026-11-09", value: 9, training: true },
    { week: "2026-11-16", value: 11, training: true },
  ]);
  assert.equal(max, 15_800);
});

test("the method footnote states the producer's rules and what it left out", () => {
  const forecast = {
    ...available([]),
    coverage: { basis: "known-subset" as const, excludedRequests: 1 },
  };
  assert.equal(
    methodNote(forecast, "cost", "28.11.2026 15:00"),
    "Method: the median of the last 4 full weeks, shaped by your usual day of the week in those weeks. The range is as wide as the method's recent misses. It turns High after 8 weeks each forecast within 15%, from complete records. 1 request without a price is left out. Calculated 28.11.2026 15:00.",
  );
});
