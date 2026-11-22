import type { PoolRouteReading } from "../contract.ts";
import { routeLine, type Tone } from "./route-line.ts";

const dot: Record<Tone, string> = {
  good: "bg-emerald-500",
  bad: "bg-red-600",
  warn: "bg-amber-500",
  off: "bg-neutral-400",
};
const text: Record<Tone, string> = {
  good: "text-emerald-700 dark:text-emerald-400",
  bad: "text-destructive",
  warn: "text-amber-700 dark:text-amber-400",
  off: "text-muted-foreground",
};

/** "Routing now": how the caller's calls through this pool leave, with a way to change it. */
export function RoutingNow({ route, onChange }: { route: PoolRouteReading; onChange: () => void }) {
  const line = routeLine(route);
  return (
    <section aria-labelledby="routing-now" className="pt-8">
      <h2 id="routing-now" className="pb-3 text-[15px] font-semibold">
        Routing now
      </h2>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 border-y py-3 text-sm">
        <span className="w-32 shrink-0 font-medium">Route</span>
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5">
          <span aria-hidden className={`inline-block size-[7px] rounded-full ${dot[line.tone]}`} />
          <span className={text[line.tone]}>{line.lead}</span>
          {line.rest !== undefined && <span className="text-muted-foreground">· {line.rest}</span>}
        </span>
        <button
          type="button"
          onClick={onChange}
          className="text-[13px] text-muted-foreground hover:text-foreground"
        >
          Change ›
        </button>
      </div>
    </section>
  );
}
