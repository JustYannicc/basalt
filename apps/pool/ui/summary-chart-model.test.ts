import assert from "node:assert/strict";
import { test } from "node:test";
import type { UsageForecast } from "../usage-forecast-contract.ts";
import type { PoolUsageSummaryResult, UsageSummaryGroup } from "../usage-overview-contract.ts";
import {
  axisTicks,
  chartAnnotations,
  chartForecast,
  forecastNote,
  tickEvery,
} from "./summary-chart-model.ts";
import { formatShort } from "./summary-format.ts";
import { busiestWeekday, cacheShare, type Day } from "./summary-model.ts";

const day = (date: string, value: number | null): Day => ({
  day: date,
  partial: false,
  values: [value],
});

const bucket = (at: string, requests: number, limited = 0) => ({
  at,
  end: at,
  partial: false,
  requests,
  failed: limited,
  limited,
  details: null,
});

const available = (days: readonly string[]): UsageForecast => ({
  status: "available",
  calculatedAt: "2026-11-26T09:41:00Z",
  timezone: "Europe/Zurich",
  method: "Median of the last 4 full weeks, shaped by day of week",
  confidence: "Medium",
  coverage: { basis: "recorded-total", excludedRequests: 0 },
  interval: 0.8,
  comparableWeeks: 4,
  trainingWeeks: [],
  misses: [],
  thisWeek: { from: "", through: "", actual: null, median: 1, low: 1, high: 1 },
  nextWeek: { from: "", through: "", actual: null, median: 1, low: 1, high: 1 },
  month: { from: "", through: "", actual: null, median: 1, low: 1, high: 1 },
  daily: days.map((date) => ({ day: date, median: 10, low: 8, high: 12 })),
});

const summary = (
  daily: readonly UsageSummaryGroup[],
  forecast: UsageForecast | undefined,
): PoolUsageSummaryResult =>
  ({
    daily,
    forecasts: {
      calculatedAt: "",
      timezone: "Europe/Zurich",
      basis: "recorded-usage",
      warnings: [],
      series: forecast
        ? [
            {
              provider: null,
              requests: forecast,
              tokens: forecast,
              apiEstimate: forecast,
              excluded: { tokens: 0, apiEstimate: 0 },
            },
          ]
        : [],
    },
  }) as unknown as PoolUsageSummaryResult;

test("the axis rounds up to a step the mock uses and draws five lines from zero", () => {
  assert.deepEqual(axisTicks(5_800), [0, 1_500, 3_000, 4_500, 6_000]);
  assert.deepEqual(axisTicks(3_104), [0, 800, 1_600, 2_400, 3_200]);
  assert.deepEqual(axisTicks(0), [0, 0.25, 0.5, 0.75, 1]);
  assert.deepEqual([tickEvery(104), tickEvery(44), tickEvery(21), tickEvery(9)], [14, 7, 2, 2]);
});

test("the tiles and axis use the mock's short figures", () => {
  assert.equal(formatShort("cost", 70_012), "$70.0k");
  assert.equal(formatShort("cost", 778.4), "$778");
  assert.equal(formatShort("cost", 12.4), "$12.40");
  assert.equal(formatShort("cost", 0.04), "$0.04");
  assert.equal(formatShort("cost", 0), "$0");
  assert.equal(formatShort("requests", 1_650_000), "1.65M");
  assert.equal(formatShort("requests", 911_400), "911k");
  assert.equal(formatShort("tokens", 282_000_000_000), "282B");
  assert.equal(formatShort("tokens", null), "—");
});

test("the forecast follows the last drawn day and is a week past 7 days, two weeks past longer", () => {
  const ahead = Array.from(
    { length: 20 },
    (_, index) => `2026-11-${String(index + 10).padStart(2, "0")}`,
  );
  const week = [
    "2026-11-20",
    "2026-11-21",
    "2026-11-22",
    "2026-11-23",
    "2026-11-24",
    "2026-11-25",
    "2026-11-26",
  ].map((date) => day(date, 1));
  const short = chartForecast(summary([], available(ahead)), "cost", week);
  assert.equal(short[0]?.day, "2026-11-27");
  assert.equal(short.length, 3, "only the forecast days after today are drawn");
  const longer = chartForecast(
    summary([], available(Array.from({ length: 20 }, (_, index) => `2026-11-${27 + index}`))),
    "cost",
    [...week, ...week.map((entry) => ({ ...entry, day: entry.day.replace("-11-2", "-11-1") }))],
  );
  assert.equal(longer.length, 14);
  assert.deepEqual(chartForecast(summary([], undefined), "cost", week), []);
});

test("the forecast's legend names why there is none, in the mock's words", () => {
  assert.equal(forecastNote(summary([], available([])), "cost", true), "Forecast, 80% range");
  // No band drawn, no 80% claim.
  assert.equal(forecastNote(summary([], available([])), "cost", false), "Forecast");
  const unavailable = (reason: "insufficient-use" | "insufficient-history"): UsageForecast => ({
    status: "unavailable",
    reason,
    comparableWeeks: 0,
    calculatedAt: "",
  });
  assert.equal(
    forecastNote(summary([], unavailable("insufficient-use")), "cost", false),
    "Forecast: Not enough use",
  );
  assert.equal(
    forecastNote(summary([], unavailable("insufficient-history")), "cost", false),
    "Forecast: Learning",
  );
  assert.equal(forecastNote(summary([], undefined), "cost", false), "Forecast: Learning");
});

test("ran-dry marks are the two heaviest refusal days drawn, oldest first, with real counts", () => {
  const daily = [
    {
      provider: "codex",
      countsOnly: false,
      buckets: [
        bucket("2026-10-17T10:00:00Z", 900, 145),
        bucket("2026-10-20T10:00:00Z", 900, 3),
        bucket("2026-10-25T10:00:00Z", 900, 200),
      ],
    },
    { provider: "claude", countsOnly: false, buckets: [bucket("2026-10-25T12:00:00Z", 50, 37)] },
  ] as unknown as UsageSummaryGroup[];
  const drawn = ["2026-10-17", "2026-10-20", "2026-10-25"].map((date) => day(date, 1));
  assert.deepEqual(chartAnnotations(summary(daily, undefined), drawn), [
    { day: "2026-10-17", count: 145, text: "Pool ran dry · 145 refusals" },
    { day: "2026-10-25", count: 237, text: "Ran dry · 237" },
  ]);
  // A refusal outside the drawn days is not marked.
  assert.deepEqual(chartAnnotations(summary(daily, undefined), [day("2026-10-20", 1)]), [
    { day: "2026-10-20", count: 3, text: "Pool ran dry · 3 refusals" },
  ]);
});

test("the busiest weekday averages only days with a value, and a tie goes to the earlier day", () => {
  // 23.11.2026 is a Monday.
  const days = [
    day("2026-11-23", 10),
    day("2026-11-24", 30),
    day("2026-11-28", 30),
    day("2026-11-30", null),
    day("2026-12-01", 30),
  ];
  assert.equal(busiestWeekday(days), "Tuesday");
  assert.equal(busiestWeekday([day("2026-11-23", null)]), null);
  assert.equal(busiestWeekday([day("2026-11-23", 0)]), null);
});

test("fresh tokens are the counted tokens not read from cache", () => {
  const tokens = (total: number, cacheRead: number) => ({
    total: { sum: String(total), known: 1, missing: 0 },
    cacheRead: { sum: String(cacheRead), known: 1, missing: 0 },
  });
  const share = cacheShare([
    {
      provider: "claude",
      countsOnly: false,
      buckets: [{ ...bucket("2026-11-23T10:00:00Z", 1), details: { tokens: tokens(100, 96) } }],
    },
  ] as unknown as UsageSummaryGroup[]);
  assert.deepEqual(share, { share: 0.96, fresh: 4, partial: false });
});
