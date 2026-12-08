import type { ReactNode } from "react";
import type { UsageForecast } from "../usage-forecast-contract.ts";
import type { PoolUsageSummaryResult } from "../usage-overview-contract.ts";
import { formatDayMonth, metricLabel } from "./summary-format.ts";
import { forecastFor, zurichDay, type Metric } from "./summary-model.ts";
import {
  confidenceChip,
  forecastSentence,
  methodNote,
  projectionLines,
  weekBars,
  weekSpan,
  type ProjectionCoverage,
} from "./summary-forecast-status.ts";
import { formatMoment, readerFormat } from "./moments.ts";
import { HeatCard } from "./summary-heat.tsx";
import { LabMark, labColor, labMarkSizes } from "./lab.tsx";
import type { LabIdentity } from "./lab-name.ts";
import { MonthCard } from "./summary-month.tsx";
import { StatusChip } from "./status-chip.tsx";

// Every number here is the producer's: median, range, confidence and misses. A bound it withheld is
// left out, never drawn from elapsed time.

// Beside the side column in the host's 1056 px frame (a 1280 window) the lab and bar columns narrow.
const columns =
  "grid grid-cols-[150px_minmax(0,1fr)_minmax(0,1fr)_230px] gap-x-[18px] max-[720px]:grid-cols-2 max-[720px]:gap-x-3.5 min-[960px]:max-[1099px]:grid-cols-[120px_minmax(0,1fr)_minmax(0,1fr)_200px] min-[960px]:max-[1099px]:gap-x-3.5";

const barWidth = 18;
const barStep = 25;
const barHeight = 46;

/** Recent weeks as bars, then this week (so far, solid) and next as dotted forecasts with ranges. */
function WeekBars({
  forecast,
  color,
}: {
  forecast: Extract<UsageForecast, { status: "available" }>;
  color: string;
}) {
  const { bars, max } = weekBars(forecast);
  const scale = (value: number) => (max > 0 ? (value / max) * (barHeight - 6) : 0);
  const ahead = [forecast.thisWeek, forecast.nextWeek];
  const first = bars.length;
  return (
    <svg
      aria-hidden="true"
      width={(first + 2) * barStep}
      height={barHeight + 12}
      viewBox={`0 0 ${(first + 2) * barStep} ${barHeight + 12}`}
      // A narrow column scales the bars down evenly instead of clipping them.
      className="block h-auto max-w-full overflow-visible text-foreground"
    >
      {bars.map((bar, index) =>
        bar.value === null ? null : (
          <rect
            key={bar.week}
            x={index * barStep}
            y={barHeight - scale(bar.value)}
            width={barWidth}
            height={scale(bar.value)}
            fill={color}
            opacity={bar.training ? 1 : 0.45}
          />
        ),
      )}
      {ahead.map((week, offset) => {
        const x = (first + offset) * barStep;
        return (
          <g key={week.from}>
            {week.low !== null && week.high !== null && (
              <rect
                x={x}
                y={barHeight - scale(week.high)}
                width={barWidth}
                height={Math.max(0, scale(week.high) - scale(week.low))}
                fill="currentColor"
                fillOpacity={0.12}
              />
            )}
            {offset === 0 && week.actual !== null && (
              <rect
                x={x}
                y={barHeight - scale(week.actual)}
                width={barWidth}
                height={scale(week.actual)}
                fill={color}
              />
            )}
            {week.median !== null && (
              <line
                x1={x}
                x2={x + barWidth}
                y1={barHeight - scale(week.median)}
                y2={barHeight - scale(week.median)}
                stroke="currentColor"
                strokeDasharray="2 2"
              />
            )}
          </g>
        );
      })}
      {bars[0] && (
        <text x={0} y={barHeight + 11} className="fill-muted-foreground text-[10px]">
          {formatDayMonth(bars[0].week)}
        </text>
      )}
      <text x={first * barStep} y={barHeight + 11} className="fill-muted-foreground text-[10px]">
        this · next
      </text>
    </svg>
  );
}

function Week({ label, lines }: { label: string; lines: ReturnType<typeof projectionLines> }) {
  return (
    <div className="grid min-w-0 content-start">
      <span className="hidden text-xs text-muted-foreground max-[720px]:block">{label}</span>
      <span className="text-base font-semibold tracking-[-0.02em] tabular-nums">{lines.value}</span>
      <span className="text-xs text-muted-foreground tabular-nums">{lines.detail}</span>
    </div>
  );
}

function ForecastRow({
  mark,
  title,
  total = false,
  forecast,
  metric,
  color,
  sentence,
  coverage,
}: {
  coverage: ProjectionCoverage;
  mark: ReactNode;
  title: string;
  /** The All labs row: tinted, with "every account" under its name, as the mock draws it. */
  total?: boolean;
  forecast: UsageForecast | undefined;
  metric: Metric;
  color: string;
  sentence: string;
}) {
  const chip = confidenceChip(forecast);
  const why = (
    <div className="grid gap-1">
      {chip && <StatusChip tone={chip.tone}>{chip.label}</StatusChip>}
      <p className="text-xs text-muted-foreground text-pretty">{sentence}</p>
    </div>
  );
  return (
    <li
      className={`${columns} items-center gap-y-3 border-b px-4 py-3 last:border-b-0 ${total ? "bg-foreground/[0.025]" : ""}`}
    >
      <div className="flex min-w-0 items-center gap-2.5 max-[720px]:col-span-2">
        {mark}
        <div className="grid min-w-0">
          <span className="truncate text-sm font-semibold">{title}</span>
          {total && <span className="text-xs text-muted-foreground">every account</span>}
        </div>
      </div>
      {forecast?.status === "available" ? (
        <>
          <Week
            label="This week"
            lines={projectionLines(forecast.thisWeek, metric, {
              ...coverage,
              asOf: forecast.calculatedAt,
            })}
          />
          <Week
            label="Next week"
            lines={projectionLines(forecast.nextWeek, metric, {
              ...coverage,
              asOf: forecast.calculatedAt,
            })}
          />
          <div className="max-[720px]:hidden">
            <WeekBars forecast={forecast} color={color} />
          </div>
          <div className="col-span-3 col-start-2 max-[720px]:col-span-2 max-[720px]:col-start-1">
            {why}
          </div>
        </>
      ) : (
        <div className="col-span-2 max-[720px]:col-span-2">{why}</div>
      )}
    </li>
  );
}

const sumTile = (
  // The mock's sum tile: every lab together has no single lab's logo.
  <span
    aria-hidden="true"
    className={`grid shrink-0 place-items-center bg-foreground/10 text-xs font-semibold ${labMarkSizes.forecast}`}
  >
    Σ
  </span>
);

export function SummaryForecasts({
  summary,
  metric,
  name,
  lab,
}: {
  summary: PoolUsageSummaryResult;
  metric: Metric;
  name: (provider: string | null) => string;
  lab: (provider: string) => LabIdentity | undefined;
}) {
  const labs = summary.forecasts.series.flatMap((series) =>
    series.provider === null ? [] : [series.provider],
  );
  const all = forecastFor(summary.forecasts, null, metric);
  const warning = summary.forecasts.warnings[0];
  const shown = [all, ...labs.map((provider) => forecastFor(summary.forecasts, provider, metric))];
  const method = shown.find((forecast) => forecast?.status === "available");
  const span =
    method?.status === "available" ? weekSpan(method.thisWeek.from, method.thisWeek.through) : null;
  const coverage = {
    gapDays: summary.historyCoverage.gapDays,
    today: zurichDay(summary.to),
    to: summary.to,
  };
  // The 8-in-10 claim is the producer's interval, so it is made only where a range is shown.
  const ranged = shown.some(
    (forecast) =>
      forecast?.status === "available" &&
      [forecast.thisWeek, forecast.nextWeek].some(
        (week) => week.low !== null && week.high !== null,
      ),
  );
  return (
    <section aria-labelledby="forecast-heading" className="mb-8 grid gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1">
        <h2 id="forecast-heading" className="text-sm font-semibold tracking-[-0.01em]">
          Where it's heading
        </h2>
        <span className="text-xs text-muted-foreground">
          From your history.{ranged ? " Ranges cover 8 in 10 outcomes." : ""}
        </span>
      </div>
      <div className="grid items-start gap-2.5 min-[960px]:grid-cols-[minmax(0,1fr)_300px] min-[1100px]:grid-cols-[minmax(0,1fr)_380px]">
        <div className="rounded-lg border bg-card">
          <div
            className={`${columns} px-4 pt-2.5 text-xs text-muted-foreground max-[720px]:hidden`}
          >
            <span>Lab</span>
            <span>This week{span ? ` (${span})` : ""}</span>
            <span>Next week</span>
            <span>Weekly {metricLabel[metric].toLowerCase()}</span>
          </div>
          <ul className="grid">
            <ForecastRow
              mark={sumTile}
              title="All labs"
              total
              forecast={all}
              metric={metric}
              color="currentColor"
              sentence={forecastSentence(all, metric, "all", warning)}
              coverage={coverage}
            />
            {labs.map((provider) => {
              const forecast = forecastFor(summary.forecasts, provider, metric);
              return (
                <ForecastRow
                  key={provider}
                  mark={<LabMark provider={provider} identity={lab(provider)} size="forecast" />}
                  title={name(provider)}
                  forecast={forecast}
                  metric={metric}
                  color={labColor(provider)}
                  sentence={forecastSentence(forecast, metric, "lab")}
                  coverage={coverage}
                />
              );
            })}
          </ul>
          {method?.status === "available" && (
            <p className="border-t px-4 pt-2.5 pb-3 text-xs text-muted-foreground text-pretty">
              {methodNote(
                method,
                metric,
                Date.parse(method.calculatedAt) < Date.parse(summary.to) - 60_000
                  ? `from records through ${formatDayMonth(zurichDay(Date.parse(method.calculatedAt) - 1))}; today is projected`
                  : formatMoment(method.calculatedAt, readerFormat),
              )}
            </p>
          )}
        </div>
        <div className="grid content-start gap-2.5">
          <MonthCard summary={summary} />
          <HeatCard summary={summary} />
        </div>
      </div>
    </section>
  );
}
