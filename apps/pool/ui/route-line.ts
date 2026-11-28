import type { PoolRouteReading } from "../contract.ts";
import { formatMoment, readerFormat } from "./moments.ts";

export type Tone = "good" | "bad" | "warn" | "off";

/** The route's state in the host's words, so the pool and the Tailscale page read the same. */
export function routeLine(
  route: PoolRouteReading,
  now = Date.now(),
): { readonly tone: Tone; readonly lead: string; readonly rest: string | undefined } {
  const exit = route.exitName ?? "your exit node";
  const since = formatMoment(
    route.since,
    readerFormat,
    new Date(route.since).toDateString() === new Date(now).toDateString()
      ? { hour: "2-digit", minute: "2-digit" }
      : undefined,
  );
  if (route.reason === "route_key_expired" || route.state === "needs_login")
    return { tone: "warn", lead: "Sign in again", rest: "Tailscale key expired" };
  if (route.state === "active")
    return { tone: "good", lead: `Models and tools via ${exit}`, rest: undefined };
  // A gateway nobody could ask has no known exit or time; the line says only what is known.
  if (route.state === "down")
    return {
      tone: "bad",
      lead: "Route down — paused",
      rest:
        route.reason === "route_gateway_unavailable"
          ? "the route can't be reached"
          : `${exit} since ${since}`,
    };
  if (route.state === "direct_fallback")
    return { tone: "warn", lead: "Direct (route down)", rest: `${exit} since ${since}` };
  // The pool shows a route only for a subscription a rule sends through it, and a route with no
  // exit refuses those calls, so off here means paused, never direct.
  return { tone: "bad", lead: "Route off — paused", rest: undefined };
}
