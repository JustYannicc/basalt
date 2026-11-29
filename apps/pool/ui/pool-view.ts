import { useCallback, useEffect, useMemo, useState } from "react";
import type { PoolApi } from "./api.ts";
import { initialPoolState, poolShown, poolViewController } from "./pool-view-controller.ts";

export { revokedMessage, unconfirmed } from "./pool-view-controller.ts";

/** The pool view for the page: the decisions live in `poolViewController`. */
export function usePool(api: PoolApi) {
  const [state, setState] = useState(initialPoolState);
  const controller = useMemo(() => poolViewController(api, setState), [api]);
  useEffect(() => controller.start(), [controller]);
  const reload = useCallback(() => controller.load(true), [controller]);
  return { ...poolShown(state), reload };
}
