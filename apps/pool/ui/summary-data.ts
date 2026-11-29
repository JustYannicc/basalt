import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { PoolApi } from "./api.ts";
import {
  summaryController,
  summaryShown,
  type SummaryQuery,
  type SummarySnapshot,
} from "./summary-controller.ts";
import { rangeKey, type Breakdown, type RangeChoice } from "./summary-model.ts";

export type { SummaryState } from "./summary-controller.ts";

/** The usage summary and capacity for the page: the decisions live in `summaryController`. */
export function useSummary(api: PoolApi, range: RangeChoice, by: Breakdown) {
  const key = rangeKey(range);
  const query = useMemo((): SummaryQuery => ({ api, key, by }), [api, key, by]);
  const [snapshot, setSnapshot] = useState<SummarySnapshot>();
  const [reading, setReading] = useState<object>();
  const [failed, setFailed] = useState<{ query: SummaryQuery; message: string }>();
  const [controller] = useState(() =>
    summaryController({ range, now: () => Date.now(), setSnapshot, setReading, setFailed }),
  );
  // Before the query's effect, so a load the new range starts reads it.
  useLayoutEffect(() => controller.choose(range), [controller, range]);
  useEffect(() => controller.start(query), [controller, query]);
  return {
    ...summaryShown(query, snapshot, reading, failed),
    reload: () => controller.load(query),
  };
}
