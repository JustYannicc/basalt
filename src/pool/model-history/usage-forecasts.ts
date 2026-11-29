import type { UsageDay, UsageForecasts } from "../../../apps/pool/usage-forecast-contract.ts";
import type { PoolUsageSeriesResult, SeriesBucket, SeriesCounts } from "./series-contract.ts";
import { addUsageDays, usageDay, usageDayStart } from "../usage-calendar.ts";
import { usageForecast } from "../usage-forecast.ts";
import type { HomeCaptureCoverage } from "./capture-coverage.ts";

interface Day {
  requests: number;
  tokens: bigint;
  tokenKnown: number;
  tokenMissing: number;
  price: bigint;
  priced: number;
  unpriced: number;
  hidden: boolean;
}
const empty = (): Day => ({
  requests: 0,
  tokens: 0n,
  tokenKnown: 0,
  tokenMissing: 0,
  price: 0n,
  priced: 0,
  unpriced: 0,
  hidden: false,
});
const scale = 1_000_000_000_000n;
const hourMs = 3_600_000;
/** The same 15 minutes the summary allows the capture behind now (summary.ts imports this module). */
const captureLagMs = 15 * 60_000;
const fixed = (value: string | null) => {
  if (value === null || !/^\d+(?:\.\d{1,12})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole!) * scale + BigInt(fraction.padEnd(12, "0"));
};

function add(into: Day, bucket: SeriesBucket | SeriesCounts) {
  into.requests += bucket.requests;
  if (!("tokens" in bucket)) {
    into.hidden = true;
    into.tokenMissing += bucket.requests;
    into.unpriced += bucket.requests;
    return;
  }
  const tokens = bucket.tokens.total;
  if (tokens.sum !== null && /^\d+$/.test(tokens.sum)) into.tokens += BigInt(tokens.sum);
  else if (tokens.known > 0) into.hidden = true;
  into.tokenKnown += tokens.known;
  into.tokenMissing += tokens.missing;
  const metric = bucket.cost.apiEstimate;
  const amount = fixed(metric?.amount ?? null);
  if (metric?.status === "available" && amount !== null) {
    into.price += amount;
    into.priced += metric.pricedRequests;
    into.unpriced += metric.excluded.unpriced + metric.excluded.unknownKind;
  } else into.unpriced += bucket.requests;
}

/** Recorded daily history only. Counts-only data never acquires invented token or price values. */
export function seriesUsageForecasts(
  result: PoolUsageSeriesResult,
  capture?: HomeCaptureCoverage,
  knownDays?: ReadonlySet<string>,
): UsageForecasts {
  const byProvider = new Map<string | null, Map<string, Day>>([[null, new Map()]]);
  const warnings: string[] = [];
  if (result.next !== null)
    return {
      calculatedAt: result.to,
      timezone: "Europe/Zurich",
      basis: "recorded-usage",
      series: [],
      warnings: [
        "This history exceeds one page. Forecasts are withheld until a complete range is available.",
      ],
    };
  if (
    result.coverage.sources.some(
      (source) => source.kind === "import" && source.backfillComplete !== true,
    )
  )
    warnings.push(
      "Imported history may still be arriving. Forecasts describe recorded usage and can change after import.",
    );
  const home = result.coverage.sources.find((source) => source.kind === "home");
  const incompleteHome =
    home !== undefined &&
    (home.backfillComplete !== true || capture === undefined || capture.incompleteHours === null);
  const missingDays = new Set(
    [...(capture?.incompleteHours ?? [])].map((hour) => usageDay(Date.parse(hour))),
  );
  const today = usageDay(Date.parse(result.to));
  // Today is always still being captured: the check ends a few minutes before now, so today is
  // never proven whole while requests arrive. Rather than withhold the current week and month all
  // day, the forecast is made as of today's start. None of today's rows counts, so no figure rests
  // on an unproven row, and the projection covers all of today. Any earlier unproven day still
  // makes its period unknown, as before.
  const todayCaptured =
    knownDays === undefined ? !incompleteHome && !missingDays.has(today) : knownDays.has(today);
  // Lag is only the last minutes the capture hasn't copied yet. An uncaptured hour of today that
  // ended before the capture's 15 minutes (summaryCaptureLagMs) is a stall: today keeps the old
  // rule, so the week and month stay unknown and the warning names it.
  const lagStart = Date.parse(result.to) - captureLagMs;
  const stalledToday = [...(capture?.incompleteHours ?? [])].some(
    (hour) => usageDay(Date.parse(hour)) === today && Date.parse(hour) + hourMs <= lagStart,
  );
  // Only a live capture lags; a pool without one has no today to wait for.
  const asOfTodayStart = home !== undefined && !todayCaptured && !incompleteHome && !stalledToday;
  if (incompleteHome && knownDays === undefined)
    warnings.push("Home capture is incomplete. Uncaptured days cannot train a usage forecast.");
  else if (
    home &&
    [...missingDays].some((day) => !asOfTodayStart || day !== today) &&
    knownDays === undefined
  )
    warnings.push(
      "Home has uncaptured requests. Affected days and current-period projections remain unknown.",
    );
  for (const group of result.groups) {
    const provider = group.key.provider ?? null;
    const map =
      provider === null ? undefined : (byProvider.get(provider) ?? new Map<string, Day>());
    if (map) byProvider.set(provider, map);
    for (const bucket of group.buckets) {
      const day = usageDay(Date.parse(bucket.at));
      if (usageDayStart(day) < Date.parse(result.from) || day > today) continue;
      for (const days of map ? [byProvider.get(null)!, map] : [byProvider.get(null)!]) {
        const value = days.get(day) ?? empty();
        add(value, bucket);
        days.set(day, value);
      }
    }
  }
  const series = [...byProvider].map(([provider, measured]) => {
    const first = [...measured.keys()].sort()[0];
    const metrics: Record<"requests" | "tokens" | "apiEstimate", UsageDay[]> = {
      requests: [],
      tokens: [],
      apiEstimate: [],
    };
    let tokenMissing = 0;
    let unpriced = 0;
    if (first && result.next === null)
      for (let day = first; day <= today; day = addUsageDays(day, 1)) {
        if (asOfTodayStart && day === today) {
          // Today's value is held at zero: the forecast is made as of today's start, so none of
          // today reaches a figure. Its request count still counts toward the 30-day use check,
          // as it did before; the estimator reads request counts for nothing else.
          const requests = (measured.get(day) ?? empty()).requests;
          for (const metric of [metrics.requests, metrics.tokens, metrics.apiEstimate])
            metric.push({ day, requests, value: 0 });
          break;
        }
        const value = measured.get(day) ?? empty();
        const captured =
          knownDays === undefined ? !incompleteHome && !missingDays.has(day) : knownDays.has(day);
        const gap =
          "Some days have uncaptured or unproven history outside native capture and certified imported ranges. Those days remain unknown.";
        if (!captured && knownDays !== undefined && !warnings.includes(gap)) warnings.push(gap);
        tokenMissing += value.tokenMissing;
        unpriced += value.unpriced;
        const cost = Number(value.price) / Number(scale);
        const tokens = Number(value.tokens);
        const row = { day, requests: value.requests };
        metrics.requests.push({ ...row, value: captured ? value.requests : null });
        metrics.tokens.push({
          ...row,
          value:
            !captured ||
            value.hidden ||
            !Number.isSafeInteger(tokens) ||
            (value.requests > 0 && value.tokenKnown === 0)
              ? null
              : tokens,
        });
        metrics.apiEstimate.push({
          ...row,
          value:
            !captured ||
            value.hidden ||
            !Number.isFinite(cost) ||
            cost > Number.MAX_SAFE_INTEGER ||
            (value.requests > 0 && value.priced === 0)
              ? null
              : cost,
        });
      }
    const calculate = (days: readonly UsageDay[], excludedRequests = 0) => {
      const forecast = usageForecast({
        days,
        calculatedAt: asOfTodayStart ? new Date(usageDayStart(today)).toISOString() : result.to,
      });
      // Back-tests cannot establish capture completeness while imports remain unconfirmed.
      return forecast.status === "available"
        ? {
            ...forecast,
            ...(excludedRequests > 0
              ? { coverage: { basis: "known-subset" as const, excludedRequests } }
              : {}),
            ...(warnings.length || excludedRequests > 0 ? { confidence: "Low" as const } : {}),
          }
        : forecast;
    };
    return {
      provider,
      requests: calculate(metrics.requests),
      tokens: calculate(metrics.tokens, tokenMissing),
      apiEstimate: calculate(metrics.apiEstimate, unpriced),
      excluded: { tokens: tokenMissing, apiEstimate: unpriced },
    };
  });
  return {
    calculatedAt: result.to,
    timezone: "Europe/Zurich",
    basis: "recorded-usage",
    warnings,
    series,
  };
}
