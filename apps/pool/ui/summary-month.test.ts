import assert from "node:assert/strict";
import { test } from "node:test";
import type { UsageForecast } from "../usage-forecast-contract.ts";
import type { PoolUsageSummaryResult, UsageSummaryBucket } from "../usage-overview-contract.ts";
import { monthCard, previousMonth } from "./summary-month.ts";

const total = { sum: "1", known: 1, missing: 0 };

function bucket(day: string, amount: string, priced = 10): UsageSummaryBucket {
  return {
    at: `${day}T11:00:00.000Z`,
    end: `${day}T12:00:00.000Z`,
    partial: false,
    requests: 10,
    failed: 0,
    limited: 0,
    details: {
      tokens: {
        input: total,
        output: total,
        cacheRead: total,
        cacheWrite: total,
        reasoning: total,
        total,
      },
      apiEstimate: {
        status: "available",
        amount,
        currency: "USD",
        pricedRequests: priced,
        excluded: { unknownKind: 0, unknownKindValue: null, unpriced: 10 - priced },
        price: null,
      },
    },
  };
}

const octoberDays = Array.from(
  { length: 31 },
  (_, index) => `2026-10-${String(index + 1).padStart(2, "0")}`,
);

const projection = (median: number | null, actual: number | null) => ({
  from: "2026-11-01",
  through: "2026-12-01",
  actual,
  median,
  low: median === null ? null : median * 0.8,
  high: median === null ? null : median * 1.2,
});

function summary(options: {
  from: string;
  forecast?: UsageForecast;
  buckets?: UsageSummaryBucket[];
  knownDays?: string[];
}) {
  const apiEstimate = options.forecast;
  return {
    from: options.from,
    to: "2026-11-28T14:00:00.000Z",
    daily: [{ provider: "claude", countsOnly: false, buckets: options.buckets ?? [] }],
    historyCoverage: {
      from: options.from,
      to: "2026-11-28T14:00:00.000Z",
      knownDays: options.knownDays ?? octoberDays,
      gapDays: [],
    },
    forecasts: {
      calculatedAt: "2026-11-28T14:00:00.000Z",
      timezone: "Europe/Zurich",
      basis: "recorded-usage",
      warnings: [],
      series:
        apiEstimate === undefined
          ? []
          : [
              {
                provider: null,
                requests: apiEstimate,
                tokens: apiEstimate,
                apiEstimate,
                excluded: { tokens: 0, apiEstimate: 0 },
              },
            ],
    },
  } as unknown as PoolUsageSummaryResult;
}

const forecast = (median: number | null, actual: number | null): UsageForecast => ({
  status: "available",
  calculatedAt: "2026-11-28T14:00:00.000Z",
  timezone: "Europe/Zurich",
  method: "Median of the last 4 full weeks, shaped by day of week",
  confidence: "Medium",
  coverage: { basis: "recorded-total", excludedRequests: 0 },
  interval: 0.8,
  comparableWeeks: 6,
  trainingWeeks: [],
  misses: [],
  thisWeek: projection(median, actual),
  nextWeek: projection(median, actual),
  month: projection(median, actual),
  daily: [],
});

// 30 Sep 22:00Z is midnight of 1 Oct in Zurich.
const fromOctober = "2026-09-30T22:00:00.000Z";

test("the month card reads the all-labs cost forecast's month", () => {
  const card = monthCard(summary({ from: fromOctober, forecast: forecast(50_000, 20_000) }));
  assert.equal(card.kind, "forecast");
  assert.equal(card.title, "November, est. cost");
  assert.equal(card.kind === "forecast" && card.value, "~$50.0k");
  assert.equal(card.kind === "forecast" && card.detail, "$40.0k – $60.0k · $20.0k so far");
  assert.equal(card.kind === "forecast" && card.progress, 0.4);
});

test("the month before is quoted only when the range covers all of it", () => {
  const buckets = [
    bucket("2026-10-01", "100"),
    bucket("2026-10-31", "50"),
    bucket("2026-11-02", "7"),
  ];
  assert.deepEqual(previousMonth(summary({ from: fromOctober, buckets }), "2026-11-01"), {
    name: "October",
    value: 150,
    atLeast: false,
  });
  // One day short of 1 Oct: never quoted short.
  assert.equal(
    previousMonth(summary({ from: "2026-10-01T22:00:00.000Z", buckets }), "2026-11-01"),
    null,
  );
});

test("an unpriced request or an unproven day makes the month a lower bound", () => {
  assert.equal(
    previousMonth(
      summary({ from: fromOctober, buckets: [bucket("2026-10-03", "9", 8)] }),
      "2026-11-01",
    )?.atLeast,
    true,
  );
  assert.equal(
    previousMonth(
      summary({
        from: fromOctober,
        buckets: [bucket("2026-10-03", "9")],
        knownDays: octoberDays.slice(1),
      }),
      "2026-11-01",
    )?.atLeast,
    true,
  );
});

test("without a forecast the card keeps its title and says why", () => {
  const card = monthCard(
    summary({
      from: fromOctober,
      forecast: {
        status: "unavailable",
        reason: "insufficient-use",
        comparableWeeks: 0,
        calculatedAt: "2026-11-28T14:00:00.000Z",
      },
    }),
  );
  assert.equal(card.kind, "none");
  assert.equal(card.title, "November, est. cost");
  assert.deepEqual(card.kind === "none" && card.chip, { label: "Not enough use", tone: "unknown" });
});
