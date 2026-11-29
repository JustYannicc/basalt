import { Button, Tabs, TabsList, TabsTrigger } from "apps/ui";
import type { ReactNode } from "react";
import type { PoolView, Provider } from "../contract.ts";
import type { PoolUsageSummaryResult } from "../usage-overview-contract.ts";
import type { PoolApi } from "./api.ts";
import { EnoughAccounts } from "./enough-accounts-view.tsx";
import { labIdentity } from "./lab-name.ts";
import { summaryLabName } from "./summary-names.ts";
import { SummaryBreakdown } from "./summary-breakdown.tsx";
import { SummaryChart } from "./summary-chart.tsx";
import type { SummaryState } from "./summary-data.ts";
import { SummaryForecasts } from "./summary-forecast.tsx";
import {
  formatCount,
  formatDay,
  formatDayMonth,
  formatDelta,
  formatMonth,
  formatShare,
  formatShort,
  metricLabel,
  plural,
} from "./summary-format.ts";
import {
  busiestWeekday,
  cacheShare,
  calendarDays,
  dayTotal,
  delta,
  incident,
  knownRuns,
  maxRangeDays,
  rangeKey,
  sinceOption,
  stack,
  summaryRange,
  total,
  type Breakdown,
  type Metric,
  type RangeChoice,
  type SummaryBounds,
} from "./summary-model.ts";

export interface SummaryControls {
  readonly range: RangeChoice;
  readonly by: Breakdown;
  readonly metric: Metric;
  readonly onRange: (range: RangeChoice) => void;
  readonly onBy: (by: Breakdown) => void;
  readonly onMetric: (metric: Metric) => void;
}

function Choice<T extends string | number>({
  label,
  value,
  options,
  onChange,
  fill = false,
}: {
  label: string;
  value: T;
  /** `phone` is a shorter label for a phone-width row ("Since Sep"); it names the tab there too. */
  options: readonly { id: T; label: string; phone?: string }[];
  onChange: (value: T) => void;
  /** On a phone, a row of its own: label column, then the list across the rest, as in the mock. */
  fill?: boolean;
}) {
  return (
    <div
      className={`flex min-w-0 max-w-full items-center gap-2 ${fill ? "max-[720px]:grid max-[720px]:grid-cols-[3.25rem_minmax(0,1fr)]" : ""}`}
    >
      <span className="text-xs text-muted-foreground">{label}</span>
      <Tabs
        className="min-w-0"
        value={String(value)}
        onValueChange={(next) => {
          const option = options.find((entry) => String(entry.id) === next);
          if (option) onChange(option.id);
        }}
      >
        {/* A label longer than the row ("Since September" in a wide font) scrolls the list,
            never the page. */}
        <TabsList
          aria-label={label}
          overflow="scroll"
          className={fill ? "max-[720px]:w-full" : undefined}
        >
          {options.map((option) => (
            <TabsTrigger key={option.id} value={String(option.id)}>
              {fill && option.phone !== undefined && option.phone !== option.label ? (
                <>
                  <span className="max-[720px]:hidden">{option.label}</span>
                  <span className="hidden max-[720px]:inline">{option.phone}</span>
                </>
              ) : (
                option.label
              )}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
    </div>
  );
}

/**
 * A member's range: the fixed windows the member route accepts, never the since-start range. A
 * demoted manager's since-start choice shows as the 7 days the member read falls back to.
 */
export function FixedRange({
  range,
  onRange,
}: {
  range: RangeChoice;
  onRange: (range: RangeChoice) => void;
}) {
  return (
    <Choice
      label="Range"
      value={range.kind === "days" ? String(range.days) : "7"}
      onChange={(key) => onRange({ kind: "days", days: Number(key) as 7 | 30 | 90 })}
      options={[
        { id: "7", label: "7 days" },
        { id: "30", label: "30 days" },
        { id: "90", label: "90 days" },
      ]}
    />
  );
}

/** The since-start label names the first retained month, or says the window is capped. */
function sinceLabel(bounds: SummaryBounds, first: string, month: "long" | "short" = "long") {
  return bounds.bounded ? `Last ${maxRangeDays} days` : `Since ${formatMonth(first, month)}`;
}

function Header({
  controls,
  updating,
  since,
  bounds,
  now,
}: {
  controls: SummaryControls;
  updating: boolean;
  since: ReturnType<typeof sinceOption>;
  /** The page's clock tick, so labels stay stable between renders. */
  now: number;
  bounds: SummaryBounds | undefined;
}) {
  const fixed: RangeChoice[] = [7, 30, 90].map((days) => ({ kind: "days", days }) as RangeChoice);
  // A selected since-start window stays offered while a newer answer is on its way.
  const sinceChoice =
    since?.choice ?? (controls.range.kind === "since" ? controls.range : undefined);
  const ranges = sinceChoice ? [...fixed, sinceChoice] : fixed;
  const label = (choice: RangeChoice, month: "long" | "short" = "long") =>
    choice.kind === "days"
      ? `${choice.days} days`
      : sinceLabel(summaryRange(choice, now), choice.first, month);
  return (
    <section className="grid min-w-0 gap-2 pt-6 pb-3">
      {/* A grid item sizes to its content by default; min-w-0 keeps the switches within a phone. */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-3">
        <div className="flex items-baseline gap-3">
          <h1 className="text-lg font-semibold tracking-[-0.02em]">How much are we using?</h1>
          {updating && (
            <span role="status" className="text-xs text-muted-foreground">
              Updating…
            </span>
          )}
        </div>
        <div className="ml-auto flex min-w-0 flex-wrap gap-x-4 gap-y-2 max-[720px]:ml-0 max-[720px]:grid max-[720px]:w-full">
          <Choice
            fill
            label="Range"
            value={rangeKey(controls.range)}
            onChange={(key) => {
              const next = ranges.find((choice) => rangeKey(choice) === key);
              if (next) controls.onRange(next);
            }}
            options={ranges.map((choice) => ({
              id: rangeKey(choice),
              label: label(choice),
              phone: label(choice, "short"),
            }))}
          />
          <Choice
            fill
            label="Show"
            value={controls.metric}
            onChange={controls.onMetric}
            options={[
              { id: "cost", label: "Est. cost" },
              { id: "tokens", label: "Tokens" },
              { id: "requests", label: "Requests" },
            ]}
          />
          <Choice
            fill
            label="By"
            value={controls.by}
            onChange={controls.onBy}
            options={[
              { id: "provider", label: "Lab" },
              { id: "model", label: "Model" },
            ]}
          />
        </div>
      </div>
      {controls.range.kind === "since" && bounds && (
        <p className="text-xs text-muted-foreground text-pretty">
          {bounds.bounded
            ? `From ${formatDay(bounds.from)}, the oldest day a ${maxRangeDays}-day range reaches. Retained requests start earlier, on ${formatDay(controls.range.first)}.`
            : `From ${formatDay(bounds.from)}, the day of the first retained request.`}
        </p>
      )}
    </section>
  );
}

/** Only failures happening now earn an alert; a quiet hour says nothing at all. */
function Incident({
  summary,
  clock,
  onHistory,
}: {
  summary: PoolUsageSummaryResult;
  /** The page's clock tick; an incident read older than a few minutes is not "right now". */
  clock: number;
  onHistory: (search: Record<string, string>) => void;
}) {
  const now = incident(summary.incidents, clock);
  if (now.state !== "failing") return null;
  return (
    <div
      role="alert"
      className="mt-3 flex gap-3 rounded-lg border border-warning/40 bg-warning/5 px-4 py-3 text-sm"
    >
      <span aria-hidden="true" className="text-warning">
        ⚠
      </span>
      <div className="grid gap-0.5">
        <span className="font-semibold">Requests are failing right now</span>
        <span className="text-xs text-muted-foreground text-pretty">
          {formatCount(now.failed)} of {plural(now.requests, "request", "requests")} in the last
          hour failed{now.partial ? "; part of the hour couldn't be read" : ""}.{" "}
          <Button
            size="xs"
            variant="link"
            className="h-auto p-0 text-xs"
            onClick={() =>
              onHistory({
                status: "failed",
                from: summary.incidents.from.slice(0, 10),
                to: summary.incidents.to.slice(0, 10),
              })
            }
          >
            See them in History
          </Button>
        </span>
      </div>
    </div>
  );
}

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 2 });

/**
 * The mock's legend line: where the counted requests come from, and what cost means. An import's
 * request count shows only when its completion certificate states one.
 */
export function Legend({ summary }: { summary: PoolUsageSummaryResult }) {
  const sources = summary.coverage.sources;
  const liveFrom = sources
    .filter((source) => source.kind !== "import")
    .map((source) => source.firstAt)
    .filter((at): at is string => at !== null)
    .sort()[0];
  // Days whose capture the producer couldn't prove; their totals may be missing requests.
  const gaps = summary.historyCoverage.gapDays.length;
  const imports = sources.filter(
    (source) => source.kind === "import" && source.firstAt !== null && source.lastAt !== null,
  );
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pb-4 text-xs text-muted-foreground">
      {imports.map((source) => {
        // A completion certificate counts the rows of its own frozen span, so it names that span.
        const proof = source.completion;
        const rows = Number(proof?.verifiedRows);
        return (
          <span key={source.source} className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="size-2.5 rounded-[2px] bg-foreground/40" />
            Imported from CLIProxyAPI · {formatDayMonth(
              proof?.frozenFrom ?? source.firstAt!,
            )} –{" "}
            {formatDayMonth(proof?.frozenTo ?? source.lastAt!)}
            {proof === undefined
              ? ", not verified complete"
              : Number.isFinite(rows) && rows > 0
                ? `, ${compact.format(rows)} requests`
                : ""}
          </span>
        );
      })}
      {liveFrom !== undefined && (
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className="size-2.5 rounded-[2px] bg-foreground/85" />
          Live pool from {formatDayMonth(liveFrom)}
        </span>
      )}
      <span>Counts every request, whichever account served it.</span>
      {gaps > 0 && (
        <span>{plural(gaps, "day", "days")} in this range may be missing requests.</span>
      )}
      <span>
        Cost = what this would cost on the labs' API, at models.dev prices. Your subscriptions cost
        less.
      </span>
      {summary.partial && <span>Part of this range couldn't be read; totals cover what was.</span>}
    </div>
  );
}

/** Known days only: an unknown day breaks the line, it never dips to zero. */
function Spark({ values }: { values: readonly (number | null)[] }) {
  const runs = knownRuns(values);
  const max = Math.max(0, ...runs.flat().map((point) => point.value));
  if (values.length < 2 || max === 0 || runs.every((run) => run.length < 2))
    return <div className="h-6" aria-hidden="true" />;
  const x = (index: number) => (index / (values.length - 1)) * 100;
  return (
    <svg viewBox="0 0 100 24" preserveAspectRatio="none" className="h-6 w-full" aria-hidden="true">
      {runs
        .filter((run) => run.length > 1)
        .map((run) => (
          <polyline
            key={run[0]!.index}
            points={run
              .map((point) => `${x(point.index)},${24 - (point.value / max) * 22}`)
              .join(" ")}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            vectorEffect="non-scaling-stroke"
          />
        ))}
    </svg>
  );
}

function Kpi(props: {
  /** The tile's accessible name; the visible label can be shorter. */
  name: string;
  label: string;
  period: string;
  value: string;
  line: ReactNode;
  /** A sparkline, or the share a thin bar shows instead. */
  spark?: readonly (number | null)[];
  bar?: number;
}) {
  return (
    <section
      aria-label={props.name}
      className="grid min-w-0 content-start gap-0.5 rounded-lg border px-3.5 pt-3 pb-2.5"
    >
      <span className="flex justify-between gap-2 text-xs text-muted-foreground">
        <span>{props.label}</span>
        <span>{props.period}</span>
      </span>
      <span className="truncate text-[22px] font-semibold tracking-[-0.02em] tabular-nums max-[720px]:text-[19px]">
        {props.value}
      </span>
      <span className="text-xs text-muted-foreground text-pretty">{props.line}</span>
      {props.bar === undefined ? (
        <span className="mt-1.5 text-muted-foreground/70">
          <Spark values={props.spark ?? []} />
        </span>
      ) : (
        <span
          aria-hidden="true"
          className="mt-3.5 block h-1.5 overflow-hidden rounded-full bg-muted"
        >
          <span
            className="block h-full bg-foreground/80"
            style={{ width: `${Math.round(props.bar * 100)}%` }}
          />
        </span>
      )}
    </section>
  );
}

/** "+547% vs the 90 days before", coloured like the approved mock: up in amber, down in green. */
function Change({
  current,
  value,
  days,
  note,
}: {
  /** This range's total; when it is unknown the line says so instead of blaming the days before. */
  current: number | null;
  value: number | null;
  days: number;
  note?: string;
}) {
  const change = formatDelta(value);
  return (
    <>
      {change !== null
        ? null
        : current === null
          ? "no total to compare"
          : `nothing in the ${days} days before to compare`}
      {change === null ? null : (
        <>
          <span
            className={
              value! > 0.005
                ? "text-warning"
                : value! < -0.005
                  ? "text-emerald-600 dark:text-emerald-400"
                  : ""
            }
          >
            {change}
          </span>{" "}
          vs the {days} days before
        </>
      )}
      {note ? ` · ${note}` : ""}
    </>
  );
}

function Kpis({
  summary,
  metric,
  period,
}: {
  summary: PoolUsageSummaryResult;
  metric: Metric;
  /** "last 90 days", or "since 5 May" for the since-start range, as By lab names it. */
  period: string;
}) {
  // The selected calendar, not just the days that had usage, so a quiet week averages honestly.
  const calendar = {
    from: summary.from,
    to: summary.to,
    knownDays: summary.historyCoverage.knownDays,
  };
  const days = (m: Metric) => stack(summary.daily, "provider", m, calendar).days.map(dayTotal);
  const cost = total(summary.daily, "cost");
  const requests = total(summary.daily, "requests");
  const tokens = total(summary.daily, "tokens");
  const before = (m: Metric) => total(summary.previousDaily, m).value;
  const share = cacheShare(summary.daily);
  const dayCount = Math.max(1, calendarDays(summary.from, summary.to).length);
  const chosen = total(summary.daily, metric);
  const selected = chosen.value;
  // The line names requests, so the busiest day is by requests, over whole days only.
  const busiest = busiestWeekday(
    stack(summary.daily, "provider", "requests", calendar).days.filter((day) => !day.partial),
  );
  const atLeast = (part: { missing: number; value: number | null }) =>
    part.missing > 0 && part.value !== null ? "≥ " : "";
  return (
    <div className="mb-2.5 grid grid-cols-4 gap-2.5 max-[720px]:grid-cols-2">
      <Kpi
        name="Est. cost"
        label="Est. cost"
        period={period}
        value={`${atLeast(cost)}${formatShort("cost", cost.value)}`}
        line={
          <Change
            current={cost.value}
            value={delta(cost.value, before("cost"))}
            days={dayCount}
            note={cost.missing > 0 ? `${formatCount(cost.missing)} unpriced` : undefined}
          />
        }
        spark={days("cost")}
      />
      <Kpi
        name="Requests"
        label="Requests"
        period={period}
        value={formatShort("requests", requests.value)}
        line={
          <Change
            current={requests.value}
            value={delta(requests.value, before("requests"))}
            days={dayCount}
          />
        }
        spark={days("requests")}
      />
      <Kpi
        name="Tokens"
        label="Tokens"
        period={period}
        value={`${atLeast(tokens)}${formatShort("tokens", tokens.value)}`}
        line={[
          share.share === null
            ? null
            : `${formatShare(share.share)} cache reads${share.partial ? " of fully counted days" : ""}`,
          share.share === null ? null : `${formatShort("tokens", share.fresh)} fresh in + out`,
          tokens.missing > 0
            ? `known for all but ${plural(tokens.missing, "request", "requests")}`
            : null,
        ]
          .filter(Boolean)
          .join(" · ")}
        {...(share.share === null ? { spark: days("tokens") } : { bar: share.share })}
      />
      <Kpi
        name={`${metricLabel[metric]} per day`}
        label="Per day"
        period="average"
        value={`${atLeast(chosen)}${formatShort(metric, selected === null ? null : selected / dayCount)}`}
        line={[
          requests.value === null
            ? null
            : `${formatShort("requests", requests.value / dayCount)} requests`,
          busiest === null ? null : `busiest ${busiest}`,
        ]
          .filter(Boolean)
          .join(" · ")}
        spark={days(metric)}
      />
    </div>
  );
}

export function SummaryOverview({
  api,
  state,
  shownBy,
  updating,
  controls,
  view,
  viewError,
  providers,
  now,
  onRetry,
  onHistory,
}: {
  api: PoolApi;
  state: SummaryState | undefined;
  /** The breakdown `state` holds; a newly chosen one shows once its own answer arrives. */
  shownBy: Breakdown;
  updating: boolean;
  controls: SummaryControls;
  view: PoolView | undefined;
  /** Why the pool view is not drawn, when an answer took it away. */
  viewError: string | undefined;
  providers: readonly Provider[];
  now: number;
  onRetry: () => void;
  /** Opens the host's History page with these filters. */
  onHistory: (search: Record<string, string>) => void;
}) {
  const summary = state?.summary;
  const name = (provider: string | null) => summaryLabName(providers, provider);
  return (
    <>
      {summary?.ok && <Incident summary={summary.value} clock={now} onHistory={onHistory} />}
      <Header
        controls={controls}
        updating={updating}
        since={summary?.ok ? sinceOption(summary.value.retainedFirstAt, now) : null}
        bounds={state?.bounds}
        now={now}
      />
      {summary === undefined ? (
        <div aria-hidden="true" className="grid gap-3">
          <div className="h-28 animate-pulse rounded-lg bg-accent" />
          <div className="h-60 animate-pulse rounded-lg bg-accent" />
        </div>
      ) : !summary.ok ? (
        <div className="mb-6 flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 px-4 py-3 text-sm">
          <span className="text-destructive">{summary.message}</span>
          <Button size="sm" variant="outline" onClick={onRetry}>
            Try again
          </Button>
        </div>
      ) : (
        <div data-summary-as-of={summary.value.asOf ?? ""}>
          <Legend summary={summary.value} />
          <Kpis
            summary={summary.value}
            metric={controls.metric}
            period={
              controls.range.kind === "since"
                ? `since ${formatDayMonth(summary.value.from)}`
                : `last ${calendarDays(summary.value.from, summary.value.to).length} days`
            }
          />
          <SummaryChart summary={summary.value} by={shownBy} metric={controls.metric} name={name} />
          <SummaryBreakdown
            api={api}
            summary={summary.value}
            by={shownBy}
            metric={controls.metric}
            view={view}
            name={name}
          />
          <SummaryForecasts
            summary={summary.value}
            metric={controls.metric}
            name={name}
            lab={(provider) => labIdentity(providers, provider)}
          />
        </div>
      )}
      <EnoughAccounts
        api={api}
        view={view}
        capacity={state?.capacity}
        summary={summary?.ok ? summary.value : undefined}
        viewError={viewError}
        now={now}
      />
    </>
  );
}
