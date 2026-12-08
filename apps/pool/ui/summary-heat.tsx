import { Button } from "apps/ui";
import { useState } from "react";
import type { PoolUsageSummaryResult } from "../usage-overview-contract.ts";
import { formatMetric } from "./summary-format.ts";
import { busiestQuietest, heatPeriod } from "./summary-heat.ts";
import { heat, heatHours } from "./summary-model.ts";

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const hours = Array.from({ length: 24 }, (_, hour) => hour);
const clock = (hour: number) => `${String(hour).padStart(2, "0")}:00`;

/** The heatmap's hours as words, so a phone or keyboard can read what each cell means. */
function HourlyValues({ summary }: { summary: PoolUsageSummaryResult }) {
  const [open, setOpen] = useState(false);
  const entries = heatHours(summary.heatmap);
  if (entries.length === 0) return null;
  return (
    <div className="mt-1 grid justify-items-start gap-2">
      <Button
        size="xs"
        variant="link"
        className="h-auto p-0 text-xs text-muted-foreground underline"
        aria-expanded={open}
        aria-controls="heatmap-hours"
        onClick={() => setOpen(!open)}
      >
        {open ? "Hide hourly values" : "Show hourly values"}
      </Button>
      {open && (
        <ul id="heatmap-hours" aria-label="Hourly values" className="grid w-full gap-y-1 text-xs">
          {entries.map((entry) => (
            <li
              key={`${entry.weekday} ${entry.hour}`}
              className="flex justify-between gap-3 border-b border-border py-1"
            >
              <span className="text-muted-foreground">
                {weekdays[entry.weekday]} {clock(entry.hour)}
              </span>
              <span className="tabular-nums">
                {entry.value === null
                  ? "Tokens not recorded"
                  : `${formatMetric("tokens", entry.value)} tokens an hour`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** "When we use it": average tokens per weekday hour in Zurich time, and its busiest and quietest. */
export function HeatCard({ summary }: { summary: PoolUsageSummaryResult }) {
  const map = summary.heatmap;
  const read = heat(map);
  const values = weekdays.flatMap((_, day) => hours.map((hour) => read(day, hour) ?? 0));
  const max = Math.max(...values, 1e-9);
  const words = map.status === "available" ? busiestQuietest(read) : null;
  return (
    <section
      aria-labelledby="heatmap-heading"
      className="grid gap-0.5 rounded-lg border bg-card px-4 pt-3.5 pb-3"
    >
      <h3 id="heatmap-heading" className="text-sm font-semibold">
        When we use it
      </h3>
      <p className="text-xs text-muted-foreground">
        Average tokens per hour, {heatPeriod(map)}, Zurich time
      </p>
      {map.status === "unavailable" ? (
        <p className="mt-2 rounded-lg border border-dashed px-4 py-6 text-sm text-muted-foreground">
          {map.reason ?? "No hourly records for this period."}
        </p>
      ) : (
        <>
          <div className="mt-2.5 grid grid-cols-[28px_repeat(24,minmax(0,1fr))] gap-[2px] text-[10px] text-muted-foreground max-[720px]:grid-cols-[24px_repeat(24,minmax(0,1fr))] max-[720px]:gap-px">
            {weekdays.map((label, day) => (
              <div key={label} className="contents">
                <span className="leading-[14px] max-[720px]:leading-[11px]">{label}</span>
                {hours.map((hour) => {
                  const value = read(day, hour);
                  return (
                    <span
                      key={hour}
                      title={`${label} ${clock(hour)}: ${value === null ? "no records" : `${formatMetric("tokens", value)} tokens an hour`}`}
                      className={`h-3.5 rounded-[2px] max-[720px]:h-[11px] ${value === null ? "border border-dashed" : "bg-foreground"}`}
                      style={value === null ? undefined : { opacity: 0.08 + (value / max) * 0.82 }}
                    />
                  );
                })}
              </div>
            ))}
            <span aria-hidden="true" />
            {hours.map((hour) => (
              <span key={hour} aria-hidden="true" className="text-center text-[9.5px]">
                {hour % 6 === 0 ? String(hour).padStart(2, "0") : ""}
              </span>
            ))}
          </div>
          {words && <p className="mt-2 text-xs text-muted-foreground text-pretty">{words}</p>}
          <HourlyValues summary={summary} />
        </>
      )}
    </section>
  );
}
