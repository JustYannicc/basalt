import { Button } from "apps/ui";
import type { ReactNode } from "react";
import type { PoolCapacityHistory } from "../capacity-contract.ts";
import type { PoolView } from "../contract.ts";
import type { Result } from "../index.ts";
import type { PoolUsageSummaryResult } from "../usage-overview-contract.ts";
import type { PoolApi } from "./api.ts";
import {
  enoughRows,
  readAgeText,
  uncountedText,
  weeklyText,
  type EnoughRow,
} from "./enough-accounts.ts";
import { whenText, type LabVerdict } from "./enough-verdict.ts";
import { healthText } from "./lab-health.ts";
import { LabMark } from "./lab.tsx";
import { labIdentity } from "./lab-name.ts";
import { formatShare, plural } from "./summary-format.ts";

const toneClass: Record<LabVerdict["tone"], string> = {
  ok: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  warn: "border-warning/30 bg-warning/10 text-warning",
  muted: "border-border bg-muted/60 text-muted-foreground",
};

function Chip({ tone, children }: { tone: LabVerdict["tone"]; children: ReactNode }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-px text-[11px] font-medium whitespace-nowrap ${toneClass[tone]}`}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {children}
    </span>
  );
}

// The approved mock's meter colours: a lot left, some left, little left.
const meterColor = (share: number) =>
  share >= 0.7 ? "bg-emerald-500" : share >= 0.3 ? "bg-amber-500" : "bg-destructive";

function Meter({ share, label }: { share: number; label: string }) {
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(share * 100)}
      className="my-1.5 h-1.5 overflow-hidden rounded-full bg-muted"
    >
      <div className={`h-full ${meterColor(share)}`} style={{ width: `${share * 100}%` }} />
    </div>
  );
}

function Weekly({ row, name, now }: { row: EnoughRow; name: string; now: number }) {
  const weekly = row.weekly;
  const why = uncountedText(row);
  if (weekly === null)
    return (
      <span className="text-xs text-muted-foreground">
        {row.notServing === row.accounts ? why : "No weekly reading"}
      </span>
    );
  const notes = [
    weekly.resetAt !== null &&
      `${weekly.resets > 1 ? "first reset" : "resets"} ${whenText(weekly.resetAt)}`,
    why,
    readAgeText(weekly.readAt, now),
  ].filter((note): note is string => typeof note === "string");
  const text = weeklyText(row);
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-baseline gap-x-1.5">
        <span className="text-[15px] font-semibold tracking-[-0.02em] whitespace-nowrap tabular-nums">
          {text.amount}
        </span>
        <span className="text-xs text-muted-foreground">{text.label}</span>
        <span className="ml-auto font-semibold tabular-nums">{formatShare(weekly.share)}</span>
      </div>
      <Meter share={weekly.share} label={`${name} weekly left`} />
      <div className="text-xs text-muted-foreground">{notes.join(" · ")}</div>
    </div>
  );
}

function FiveHour({ row, name, now }: { row: EnoughRow; name: string; now: number }) {
  if (row.fiveHour === null)
    return (
      <span className="text-xs text-muted-foreground">
        {row.fiveHourExpected ? "No 5-hour reading" : "no 5-hour window"}
      </span>
    );
  const age = readAgeText(row.fiveHour.readAt, now);
  return (
    <div className="min-w-0">
      <div className="flex items-baseline gap-1.5">
        <span className="text-[15px] font-semibold tracking-[-0.02em] tabular-nums">
          {formatShare(row.fiveHour.share)}
        </span>
        <span className="text-xs text-muted-foreground">
          left
          {row.fiveHour.of < row.serving ? ` · ${row.fiveHour.of} of ${row.serving} accounts` : ""}
        </span>
      </div>
      <Meter share={row.fiveHour.share} label={`${name} 5-hour left`} />
      {age !== null && <div className="text-xs text-muted-foreground">{age}</div>}
    </div>
  );
}

function Accounts({ row, api }: { row: EnoughRow; api: PoolApi }) {
  const health = row.health;
  const open = () =>
    void api.navigate(
      health?.kind === "problem" && health.account !== null
        ? { account: health.account }
        : { tab: "accounts" },
    );
  return (
    <div className="grid min-w-0 justify-items-start gap-1">
      {health !== null &&
        (health.kind === "problem" ? (
          <button
            type="button"
            onClick={open}
            aria-label={`${healthText(health)}: open in Accounts`}
            className="rounded-full"
          >
            <Chip tone="warn">
              <span className="underline underline-offset-2">{healthText(health)}</span>
            </Chip>
          </button>
        ) : (
          <Chip tone={health.kind === "healthy" ? "ok" : "muted"}>{healthText(health)}</Chip>
        ))}
      {row.resets !== null && (
        <Button
          size="xs"
          variant="link"
          className="h-auto p-0 text-left text-xs font-normal whitespace-normal text-muted-foreground"
          onClick={() => void api.navigate({ tab: "accounts" })}
        >
          {row.resets}
        </Button>
      )}
    </div>
  );
}

function Verdict({ verdict }: { verdict: LabVerdict | null }) {
  if (verdict === null)
    return <div aria-hidden="true" className="h-9 w-full animate-pulse rounded bg-accent" />;
  return (
    <div className="grid min-w-0 gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={verdict.tone}>{verdict.chip}</Chip>
        {verdict.title && <span className="text-sm font-semibold">{verdict.title}</span>}
      </div>
      <p className="text-xs text-muted-foreground text-pretty">{verdict.text}</p>
    </div>
  );
}

const columns =
  "grid grid-cols-[minmax(0,11rem)_minmax(0,10rem)_minmax(0,1.2fr)_minmax(0,7rem)_minmax(0,1.4fr)] gap-x-5 max-[720px]:grid-cols-2 max-[720px]:gap-y-3";

/** "Do we have enough accounts?": one row per lab, in accounts' worth, from the host's account state. */
export function EnoughAccounts({
  api,
  view,
  capacity,
  summary,
  failed,
  now,
}: {
  api: PoolApi;
  view: PoolView | undefined;
  capacity: Result<PoolCapacityHistory> | undefined;
  summary: PoolUsageSummaryResult | undefined;
  /** The usage read failed, so no capacity answer will follow it. */
  failed: boolean;
  now: number;
}) {
  const rows = view === undefined ? undefined : enoughRows(view, capacity, summary, now, failed);
  // A pool without accounts shows its own first-account prompt instead.
  if (rows?.length === 0) return null;
  return (
    <section aria-labelledby="enough-heading" className="grid gap-3 pt-10">
      <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1">
        <h2 id="enough-heading" className="text-base font-semibold tracking-[-0.015em]">
          Do we have enough accounts?
        </h2>
        <span className="text-xs text-muted-foreground text-pretty">
          Total use against total limits per lab, from the labs' readings and the refusals in your
          history
        </span>
      </div>
      {rows === undefined ? (
        <div aria-hidden="true" className="h-40 animate-pulse rounded-lg bg-accent" />
      ) : (
        <div className="rounded-lg border">
          <div
            aria-hidden="true"
            className={`${columns} border-b px-4 py-2 text-xs text-muted-foreground max-[720px]:hidden`}
          >
            <span>Lab</span>
            <span>Accounts</span>
            <span>Weekly left</span>
            <span>5-hour left</span>
            <span>Verdict</span>
          </div>
          <ul>
            {rows.map((row, index) => {
              const identity = labIdentity(view?.providers, row.lab);
              const name = identity?.name ?? row.lab;
              return (
                <li
                  key={row.lab}
                  aria-labelledby={`enough-lab-${row.lab}`}
                  className={`${columns} items-center px-4 py-3 ${index === 0 ? "" : "border-t"}`}
                >
                  <div className="flex min-w-0 items-center gap-3 max-[720px]:col-span-2">
                    <LabMark provider={row.lab} identity={identity} size="large" />
                    <div className="grid min-w-0">
                      <span id={`enough-lab-${row.lab}`} className="truncate text-sm font-semibold">
                        {identity?.name ?? "…"}
                      </span>
                      <span className="truncate text-xs text-muted-foreground">
                        {[plural(row.accounts, "account", "accounts"), ...row.plans].join(" · ")}
                      </span>
                    </div>
                  </div>
                  <div className="max-[720px]:col-span-2">
                    <Accounts row={row} api={api} />
                  </div>
                  <Weekly row={row} name={name} now={now} />
                  <FiveHour row={row} name={name} now={now} />
                  <div className="max-[720px]:col-span-2">
                    <Verdict verdict={row.verdict} />
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
