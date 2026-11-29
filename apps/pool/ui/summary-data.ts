import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { PoolApi } from "./api.ts";
import { summaryController } from "./summary-controller.ts";
import { noParts, summaryShown, type SummaryQuery } from "./summary-draw.ts";
import { rangeKey, type Breakdown, type RangeChoice } from "./summary-model.ts";

export type { SummaryState } from "./summary-draw.ts";

/**
 * The usage summary and capacity for the page: the reads live in `summaryController`, and what is
 * drawn follows from them through `summaryShown`.
 */
export function useSummary(api: PoolApi, range: RangeChoice, by: Breakdown) {
  const key = rangeKey(range);
  const query = useMemo((): SummaryQuery => ({ api, key, by }), [api, key, by]);
  const [parts, setParts] = useState(noParts);
  const [reading, setReading] = useState<object>();
  const [controller] = useState(() =>
    summaryController({ range, now: () => Date.now(), setParts, setReading }),
  );
  // Before the query's effect, so a load the new range starts reads it.
  useLayoutEffect(() => controller.choose(range), [controller, range]);
  useEffect(() => controller.start(query), [controller, query]);
  // Derived once per change, so what depends on the drawn capacity is not rebuilt every render.
  const shown = useMemo(() => summaryShown(query, parts, reading), [query, parts, reading]);
  return { ...shown, reload: () => controller.load(query) };
}
