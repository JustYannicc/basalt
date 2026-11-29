import type { PoolUsageSummaryResult } from "../usage-overview-contract.ts";
import { formatShort } from "./summary-format.ts";
import { monthCard } from "./summary-month.ts";
import { StatusChip } from "./status-chip.tsx";

/** The mock's month card: this month's est. cost so far and where it lands. */
export function MonthCard({ summary }: { summary: PoolUsageSummaryResult }) {
  const card = monthCard(summary);
  const previous = card.previous;
  return (
    <section aria-label={card.title} className="grid gap-0.5 rounded-lg border bg-card px-4 py-3.5">
      <span className="text-xs text-muted-foreground">{card.title}</span>
      <span
        className={`text-2xl font-semibold tracking-[-0.02em] tabular-nums ${card.kind === "none" || card.value === "—" ? "text-muted-foreground" : ""}`}
      >
        {card.kind === "forecast" ? card.value : "—"}
      </span>
      {card.kind === "forecast" ? (
        <>
          <span className="text-xs text-muted-foreground tabular-nums">{card.detail}</span>
          {card.progress !== null && (
            <span aria-hidden="true" className="mt-2 h-1.5 overflow-hidden rounded-full bg-accent">
              <span
                className="block h-full rounded-full bg-foreground/85"
                style={{ width: `${(card.progress * 100).toFixed(1)}%` }}
              />
            </span>
          )}
        </>
      ) : (
        <span className="grid gap-1 text-xs text-muted-foreground text-pretty">
          {card.chip && <StatusChip tone={card.chip.tone}>{card.chip.label}</StatusChip>}
          {card.sentence}
        </span>
      )}
      <p className="mt-1.5 text-xs text-muted-foreground text-pretty">
        {previous &&
          `${previous.name} was ${previous.atLeast ? "at least " : ""}${formatShort("cost", previous.value)}. `}
        At API prices; your subscriptions cost a fraction.
      </p>
    </section>
  );
}
