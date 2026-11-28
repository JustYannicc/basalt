import type { UsageSummaryHeatmap } from "../usage-overview-contract.ts";
import { formatDayMonth } from "./summary-format.ts";
import { zurichDay } from "./summary-model.ts";

// The heatmap's words: its period, and the busiest and quietest times read from its own cells.

const shift = (day: string, days: number) =>
  new Date(Date.parse(`${day}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** "last 8 weeks" when the producer's window is exactly that; otherwise its own dates. */
export function heatPeriod(map: Pick<UsageSummaryHeatmap, "from" | "to">) {
  const first = zurichDay(map.from);
  const last = zurichDay(map.to);
  return first === shift(last, -56)
    ? "last 8 weeks"
    : `${formatDayMonth(first)} – ${formatDayMonth(last)}`;
}

const days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const parts = ["early mornings", "mornings", "afternoons", "evenings"];
const groups = [
  { name: "", days: [0, 1, 2, 3, 4, 5, 6] },
  { name: "weekday ", days: [0, 1, 2, 3, 4] },
  { name: "weekend ", days: [5, 6] },
];

interface Block {
  readonly day: number;
  readonly part: number;
  readonly mean: number;
}

/** Blocks closer to the extreme than this share of the week's spread count as tied with it. */
const tie = 0.1;

/**
 * Names a set of tied blocks. When every day of a group shares one part of the day, the group
 * names it ("weekday early mornings"); otherwise the two most extreme blocks are named.
 */
function describe(set: readonly Block[]) {
  const named: string[] = [];
  for (let part = 0; part < parts.length && named.length < 2; part++) {
    const inPart = new Set(set.filter((block) => block.part === part).map((block) => block.day));
    const group = groups.find((entry) => entry.days.every((day) => inPart.has(day)));
    if (group) named.push(`${group.name}${parts[part]}`);
  }
  if (named.length > 0) return named.join(" and ");
  return set
    .slice(0, 2)
    .map((block) => `${days[block.day]} ${parts[block.part]}`)
    .join(" and ");
}

/**
 * "Busiest: Saturday mornings. Quietest: weekday early mornings." from the cells' 6-hour blocks.
 * A week whose blocks differ by less than a tenth of the busiest says so instead of naming one.
 */
export function busiestQuietest(read: (weekday: number, hour: number) => number | null) {
  const blocks: Block[] = [];
  for (let day = 0; day < 7; day++)
    for (let part = 0; part < parts.length; part++) {
      const values = Array.from({ length: 6 }, (_, offset) => read(day, part * 6 + offset)).filter(
        (value): value is number => value !== null,
      );
      if (values.length > 0)
        blocks.push({ day, part, mean: values.reduce((a, b) => a + b, 0) / values.length });
    }
  if (blocks.length === 0) return null;
  const max = Math.max(...blocks.map((block) => block.mean));
  const min = Math.min(...blocks.map((block) => block.mean));
  if (max <= 0) return null;
  if (max - min <= max * tie) return "Use is about even across the week.";
  const spread = max - min;
  const busy = blocks
    .filter((block) => block.mean >= max - spread * tie)
    .sort((a, b) => b.mean - a.mean);
  const quiet = blocks
    .filter((block) => block.mean <= min + spread * tie)
    .sort((a, b) => a.mean - b.mean);
  return `Busiest: ${describe(busy)}. Quietest: ${describe(quiet)}.`;
}
