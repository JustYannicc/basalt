import type { ReactNode } from "react";

/** The approved mock's status chip: a dot and words, coloured only where the tone says something. */
export type ChipTone = "ok" | "warn" | "unknown";

const toneClass: Record<ChipTone, string> = {
  ok: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  warn: "border-warning/30 bg-warning/10 text-warning",
  unknown: "border-border bg-muted/60 text-muted-foreground",
};

export function StatusChip({ tone, children }: { tone: ChipTone; children: ReactNode }) {
  return (
    <span
      className={`inline-flex w-fit items-center gap-1.5 rounded-full border px-2 py-px text-[11px] font-medium whitespace-nowrap ${toneClass[tone]}`}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {children}
    </span>
  );
}
