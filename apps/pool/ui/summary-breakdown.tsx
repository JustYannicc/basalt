import { Button } from "apps/ui";
import { useState } from "react";
import type { PoolView } from "../contract.ts";
import type { PoolUsageSummaryResult } from "../usage-overview-contract.ts";
import type { PoolApi } from "./api.ts";
import { LabMark, labColor } from "./lab.tsx";
import { labIdentity } from "./lab-name.ts";
import { summaryLabExplanation } from "./summary-names.ts";
import { accountsInPoolText } from "./overview-accounts.ts";
import { Drilldown, useAccounts } from "./summary-accounts.tsx";
import { knownRuns, type Breakdown, type Metric, type Total } from "./summary-model.ts";
import { formatShort } from "./summary-format.ts";
import {
  formatTableShare,
  partialTotalsNote,
  rangeText,
  summaryTable,
  unnamedLabNote,
  type TableRow,
} from "./summary-table.ts";

/** The mock's 96×20 line over the window's days; an unknown day breaks it instead of dipping. */
function Sparkline({ values, color }: { values: readonly (number | null)[]; color: string }) {
  const runs = knownRuns(values).filter((run) => run.length > 1);
  const max = Math.max(0, ...runs.flat().map((point) => point.value));
  if (values.length < 2 || max === 0 || runs.length === 0)
    return <span aria-hidden="true" className="block h-5 w-24" />;
  const x = (index: number) => (index / (values.length - 1)) * 96;
  return (
    <svg aria-hidden="true" width="96" height="20" className="block">
      {runs.map((run) => (
        <polyline
          key={run[0]!.index}
          points={run
            .map(
              (point) =>
                `${x(point.index).toFixed(1)},${(19 - (point.value / max) * 17).toFixed(1)}`,
            )
            .join(" ")}
          fill="none"
          stroke={color}
          strokeWidth="1.3"
        />
      ))}
    </svg>
  );
}

function Share({ share, color }: { share: number | null; color: string }) {
  if (share === null) return <span className="text-muted-foreground">—</span>;
  return (
    <span className="flex items-center justify-end gap-2">
      <span className="tabular-nums">{formatTableShare(share)}</span>
      <span aria-hidden="true" className="h-1.5 w-[90px] overflow-hidden rounded-full bg-accent">
        <span
          className="block h-full"
          style={{ width: `${(share * 100).toFixed(1)}%`, background: color }}
        />
      </span>
    </span>
  );
}

const cell = "px-2.5 py-2.5 align-middle max-[720px]:px-2";
const head =
  "px-2.5 py-2 max-[720px]:px-2 text-left text-xs font-medium whitespace-nowrap text-muted-foreground";
// The mock hides these columns on a phone (its `hide-m`).
const wide = "max-[720px]:hidden";

/** A known sum never reads as the whole when some requests lack the metric: "≥ $3.1k". */
const short = (metric: Metric, total: Total) =>
  `${total.missing > 0 && total.value !== null ? "≥ " : ""}${formatShort(metric, total.value)}`;

function Figures({ row, color }: { row: TableRow; color: string }) {
  return (
    <>
      <td className={`${cell} ${wide}`}>
        <Sparkline values={row.spark} color={color} />
      </td>
      <td className={`${cell} text-right tabular-nums`}>{formatShort("requests", row.requests)}</td>
      <td className={`${cell} ${wide} text-right tabular-nums`}>{short("tokens", row.tokens)}</td>
      <td className={`${cell} text-right tabular-nums`}>{short("cost", row.cost)}</td>
      <td className={`${cell} ${wide} text-right`}>
        <Share share={row.share} color={color} />
      </td>
    </>
  );
}

const shareOf: Record<Metric, string> = {
  cost: "Share of est. cost",
  tokens: "Share of tokens",
  requests: "Share of requests",
};

export function SummaryBreakdown({
  api,
  summary,
  by,
  metric,
  view,
  name,
}: {
  api: PoolApi;
  summary: PoolUsageSummaryResult;
  by: Breakdown;
  metric: Metric;
  view: PoolView | undefined;
  name: (provider: string | null) => string;
}) {
  const groups = by === "model" ? (summary.models?.groups ?? []) : summary.daily;
  const table = summaryTable(groups, by, metric, {
    from: summary.from,
    to: summary.to,
    knownDays: summary.historyCoverage.knownDays,
  });
  const unnamed =
    table.unnamed === null
      ? null
      : unnamedLabNote(table.unnamed, metric, summaryLabExplanation(groups));
  const partial = partialTotalsNote(table.rows);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const accounts = useAccounts(api, summary, by === "provider" && open.size > 0);
  const toggle = (lab: string) => {
    const next = new Set(open);
    if (next.has(lab)) next.delete(lab);
    else next.add(lab);
    setOpen(next);
  };
  const modelLab = (model: string | null) =>
    groups.find((group) => (group.model ?? null) === model)?.provider ?? null;
  const notes = [unnamed, partial].filter((note) => note !== null);
  return (
    <section aria-labelledby="usage-breakdown-heading" className="mb-8 grid gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1">
        <h2 id="usage-breakdown-heading" className="text-sm font-semibold tracking-[-0.01em]">
          {by === "model" ? "By model" : "By lab"}
        </h2>
        <span className="text-xs text-muted-foreground">{rangeText(summary.from, summary.to)}</span>
      </div>
      {by === "model" && summary.models?.status !== "available" ? (
        <p className="text-sm text-muted-foreground">
          {summary.models?.reason ?? "Models aren't available for this range."}
        </p>
      ) : table.rows.length === 0 && notes.length === 0 ? (
        <p className="text-sm text-muted-foreground">No usage in this range.</p>
      ) : (
        <div className="rounded-lg border bg-card pt-1 pb-1.5 text-sm">
          {table.rows.length > 0 && (
            <table className="w-full border-collapse">
              <thead>
                <tr className="border-b">
                  <th className={head}>{by === "model" ? "Model" : "Lab"}</th>
                  <th className={`${head} ${wide}`}>{table.sparkLabel}</th>
                  <th className={`${head} text-right`}>Requests</th>
                  <th className={`${head} ${wide} text-right`}>Tokens</th>
                  <th className={`${head} text-right`}>Est. cost</th>
                  <th className={`${head} ${wide} text-right`}>{shareOf[metric]}</th>
                </tr>
              </thead>
              {table.rows.map((row) => {
                const lab = by === "provider" ? row.key : null;
                const color = labColor(by === "provider" ? row.key : modelLab(row.key));
                const expanded = lab !== null && open.has(lab);
                const inPool = lab === null ? null : accountsInPoolText(view, lab);
                return (
                  <tbody key={row.key ?? "none"} className="border-b last:border-b-0">
                    <tr>
                      <td className={cell}>
                        {lab !== null ? (
                          <div className="flex min-w-0 items-center gap-2.5">
                            <LabMark provider={lab} identity={labIdentity(view?.providers, lab)} />
                            <div className="grid min-w-0">
                              <span className="truncate font-medium">{name(lab)}</span>
                              {inPool === null ? (
                                // Until the pool view arrives the count is unknown, never "none".
                                <span
                                  aria-hidden="true"
                                  className="my-0.5 h-3 w-24 animate-pulse rounded bg-accent"
                                />
                              ) : (
                                <span className="text-xs text-muted-foreground">{inPool}</span>
                              )}
                            </div>
                            <Button
                              size="xs"
                              variant="link"
                              className="ml-auto px-0 text-xs text-muted-foreground underline"
                              aria-expanded={expanded}
                              aria-controls={`accounts-${lab}`}
                              onClick={() => toggle(lab)}
                            >
                              Accounts {expanded ? "▾" : "▸"}
                            </Button>
                          </div>
                        ) : (
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span
                              aria-hidden="true"
                              className="size-2.5 shrink-0 rounded-[2px]"
                              style={{ background: color }}
                            />
                            <div className="grid min-w-0">
                              <span className="truncate font-mono text-xs">
                                {row.key ?? "Unknown model"}
                              </span>
                              <span className="text-xs text-muted-foreground">
                                {name(modelLab(row.key))}
                              </span>
                            </div>
                          </div>
                        )}
                      </td>
                      <Figures row={row} color={color} />
                    </tr>
                    {expanded && (
                      <tr>
                        <td colSpan={6} className="p-0">
                          <div id={`accounts-${lab}`} className="bg-muted/40 pb-1">
                            <Drilldown
                              read={accounts.result}
                              lab={lab}
                              metric={metric}
                              view={view}
                              onRetry={accounts.retry}
                            />
                          </div>
                        </td>
                      </tr>
                    )}
                  </tbody>
                );
              })}
            </table>
          )}
          {notes.map((note) => (
            <p key={note} className="px-3 pt-2.5 pb-1 text-xs text-muted-foreground text-pretty">
              {note}
            </p>
          ))}
        </div>
      )}
    </section>
  );
}
