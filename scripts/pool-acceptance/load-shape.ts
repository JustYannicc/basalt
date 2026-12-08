import { AcceptanceFailure, isObject, type JsonObject } from "./types.ts";
import { judgesUnstreamed, type Shape, type VerdictKind } from "./load-verdict.mjs";

/** One kind of call in the mix: which protocol, which prompt, and the profile it is judged by. */
export interface LoadKind extends VerdictKind {
  readonly name: string;
  /** Its share of the mix, against the other kinds' weights. */
  readonly weight: number;
  /** The mock profile's own time to first byte; a call more than `delayBarMs` above it is delayed. */
  readonly ttfbProfileMs: number;
}

export interface LoadRamp {
  /** Workers sending from the start. */
  readonly from: number;
  /** Workers added at each step, until `concurrency`. */
  readonly step: number;
  readonly intervalMs: number;
}

export interface LoadShape {
  /** Workers at the end of the ramp; each sends its calls one after another. */
  readonly concurrency: number;
  /**
   * How long each worker waits after a call ends before it starts its next: a person's or an
   * agent's time between calls. 0 sends back to back.
   */
  readonly thinkMs: number;
  /** No call starts after this long; calls in flight then still finish. */
  readonly durationMs: number;
  /** At most this many calls in all, when set: a short smoke run. */
  readonly calls: number | undefined;
  readonly ramp: LoadRamp | undefined;
  /** Sends per call while the answer says retry, the first included. Each one is recorded. */
  readonly maxAttempts: number;
  readonly attemptTimeoutMs: number;
  readonly mix: readonly LoadKind[];
  /**
   * What a call that does not pass does to the run: `stop`, the default, stops it; `count` lets it
   * run its whole length and counts every call, and such a run never passes.
   */
  readonly onNonPass: "stop" | "count";
}

/** A call is delayed when its first byte comes this much later than its profile's. Not an input. */
export const delayBarMs = 30_000;

const shapes: readonly Shape[] = ["chat", "responses", "messages"];
// The models the test pool's two emulated accounts serve, one per protocol (docs/pools.md).
const defaultModels: Record<Shape, string> = {
  chat: "emulated-chat",
  responses: "emulated-codex",
  messages: "emulated-claude",
};
// The mock's fixture profiles (scripts/emulated-upstream/fixtures.mjs): its ttft for each prompt.
const profileMs = { short: 200, long: 300 };
// The pool's own rule for a model name (src/pool/provider-accounts/definitions.ts).
const modelName = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/u;
const kindName = /^[a-z0-9][a-z0-9-]{0,39}$/u;

const kind = (shape: Shape, prompt: "short" | "long", weight: number): LoadKind => ({
  name: `${shape}-${prompt}`,
  shape,
  prompt,
  stream: true,
  model: defaultModels[shape],
  weight,
  ttfbProfileMs: profileMs[prompt],
});

/** The short answer streamed in rotation across the three protocols, and the long count. */
export const defaultMix: readonly LoadKind[] = [
  ...shapes.map((shape) => kind(shape, "short", 20)),
  ...shapes.map((shape) => kind(shape, "long", 5)),
];

export const defaultShape: LoadShape = {
  concurrency: 5,
  thinkMs: 0,
  durationMs: 10 * 60_000,
  calls: undefined,
  ramp: undefined,
  maxAttempts: 4,
  attemptTimeoutMs: 5 * 60_000,
  mix: defaultMix,
  onNonPass: "stop",
};

const refuse = (field: string, rule: string): never => {
  throw new AcceptanceFailure(`POOL_LOAD_SHAPE ${field} must be ${rule}`);
};

/** A field's value, or `fallback` when it is absent. A null is a value: it is refused, never the default. */
const given = (input: JsonObject, field: string, fallback?: unknown) =>
  input[field] === undefined ? fallback : input[field];

/**
 * The fields each level of the shape takes. Any other key is refused, so a misspelt key or one from
 * a newer sheet never runs as if it were absent.
 */
const fields = {
  shape: [
    "concurrency",
    "thinkSeconds",
    "durationMinutes",
    "calls",
    "ramp",
    "maxAttempts",
    "attemptTimeoutSeconds",
    "onNonPass",
    "mix",
  ],
  ramp: ["from", "step", "intervalSeconds"],
  kind: ["shape", "prompt", "stream", "model", "name", "weight", "ttfbProfileMs"],
} as const;

function known(input: JsonObject, at: string, allowed: readonly string[]) {
  for (const key of Object.keys(input))
    if (!allowed.includes(key))
      throw new AcceptanceFailure(
        `POOL_LOAD_SHAPE ${at}${JSON.stringify(key.slice(0, 64))} is not a field of the shape; it takes ${allowed.join(", ")}`,
      );
}

function integer(
  input: JsonObject,
  field: string,
  min: number,
  max: number,
  fallback?: number,
  at = "",
) {
  const value = given(input, field, fallback);
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max)
    return refuse(`${at}${field}`, `a whole number from ${min} to ${max}`);
  return value as number;
}

function parseKind(input: unknown, index: number): LoadKind {
  const at = `mix[${index}]`;
  if (!isObject(input)) return refuse(at, "an object");
  known(input, `${at}.`, fields.kind);
  const shape = input.shape;
  if (!shapes.includes(shape as Shape)) return refuse(`${at}.shape`, "chat, responses or messages");
  const prompt = given(input, "prompt", "short");
  if (prompt !== "short" && prompt !== "long") return refuse(`${at}.prompt`, "short or long");
  const stream = given(input, "stream", true);
  if (typeof stream !== "boolean") return refuse(`${at}.stream`, "true or false");
  // The seam for unstreamed calls: data turns them on once the emulated shapes judge them.
  if (!stream && !judgesUnstreamed)
    return refuse(`${at}.stream`, "true until the emulated shapes judge a non-streamed answer");
  const model = given(input, "model", defaultModels[shape as Shape]);
  if (typeof model !== "string" || !modelName.test(model))
    return refuse(`${at}.model`, "a model name the pool accepts");
  const name = given(input, "name", `${shape}-${prompt}${stream ? "" : "-unstreamed"}`);
  if (typeof name !== "string" || !kindName.test(name))
    return refuse(`${at}.name`, "lowercase letters, digits and dashes");
  return {
    name,
    shape: shape as Shape,
    prompt,
    stream,
    model,
    weight: integer(input, "weight", 1, 1_000, undefined, `${at}.`),
    ttfbProfileMs: integer(input, "ttfbProfileMs", 0, 60_000, profileMs[prompt], `${at}.`),
  };
}

/** Only the exact words: anything else is refused, so a misspelt count never runs as a stop. */
function onNonPass(input: JsonObject): LoadShape["onNonPass"] {
  const value = given(input, "onNonPass", "stop");
  if (value !== "stop" && value !== "count") return refuse("onNonPass", "stop or count");
  return value;
}

/** The shape a dispatch asks for, as JSON; empty is the default warm baseline. */
export function parseLoadShape(text: string | undefined): LoadShape {
  if (!text?.trim()) return defaultShape;
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    return refuse("", "JSON");
  }
  if (!isObject(input)) return refuse("", "a JSON object");
  known(input, "", fields.shape);
  const concurrency = integer(input, "concurrency", 1, 500, defaultShape.concurrency);
  const minutes = integer(input, "durationMinutes", 1, 120, defaultShape.durationMs / 60_000);
  let ramp: LoadRamp | undefined;
  if (input.ramp !== undefined) {
    if (!isObject(input.ramp)) return refuse("ramp", "an object");
    known(input.ramp, "ramp.", fields.ramp);
    ramp = {
      from: integer(input.ramp, "from", 1, concurrency, undefined, "ramp."),
      step: integer(input.ramp, "step", 1, concurrency, undefined, "ramp."),
      intervalMs: integer(input.ramp, "intervalSeconds", 1, 3_600, undefined, "ramp.") * 1_000,
    };
  }
  const mix = given(input, "mix", defaultMix);
  if (!Array.isArray(mix) || mix.length < 1 || mix.length > 20)
    return refuse("mix", "a list of 1 to 20 kinds");
  const kinds = input.mix === undefined ? defaultMix : mix.map(parseKind);
  if (new Set(kinds.map((entry) => entry.name)).size !== kinds.length)
    return refuse("mix", "kinds with distinct names");
  return {
    concurrency,
    durationMs: minutes * 60_000,
    calls: input.calls === undefined ? undefined : integer(input, "calls", 1, 1_000_000),
    ramp,
    maxAttempts: integer(input, "maxAttempts", 1, 10, defaultShape.maxAttempts),
    thinkMs: integer(input, "thinkSeconds", 0, 600, defaultShape.thinkMs / 1_000) * 1_000,
    attemptTimeoutMs:
      integer(input, "attemptTimeoutSeconds", 10, 600, defaultShape.attemptTimeoutMs / 1_000) *
      1_000,
    mix: kinds,
    onNonPass: onNonPass(input),
  };
}

/** When worker `index` starts, from the run's start: the ramp's first workers at once. */
export function workerStartMs(shape: LoadShape, index: number) {
  const ramp = shape.ramp;
  if (!ramp || index < ramp.from) return 0;
  return Math.ceil((index - ramp.from + 1) / ramp.step) * ramp.intervalMs;
}

/** The mix's kinds in a smooth weighted rotation: every kind spread evenly, the same every run. */
export function kindRotation(mix: readonly LoadKind[]) {
  const total = mix.reduce((sum, entry) => sum + entry.weight, 0);
  const current = mix.map(() => 0);
  return () => {
    let best = 0;
    for (const [index, entry] of mix.entries()) {
      current[index]! += entry.weight;
      if (current[index]! > current[best]!) best = index;
    }
    current[best]! -= total;
    return mix[best]!;
  };
}

// An ISO time with its zone, so no runner's local zone moves the kill.
const isoTime =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-](\d{2}):(\d{2}))$/u;

/** Every field within its calendar: `Date.parse` rolls 30 February into March and 24:00 into tomorrow. */
function onCalendar(fields: readonly string[]) {
  const [year, month, day, hour, minute, second, zoneHour = "0", zoneMinute = "0"] =
    fields.map(Number);
  const days = new Date(Date.UTC(year!, month!, 0)).getUTCDate();
  return (
    month! >= 1 &&
    month! <= 12 &&
    day! >= 1 &&
    day! <= days &&
    hour! <= 23 &&
    minute! <= 59 &&
    second! <= 59 &&
    Number(zoneHour) <= 23 &&
    Number(zoneMinute) <= 59
  );
}

/** A kill time given as epoch milliseconds or an ISO time; anything else is no time. */
export function killTime(value: string | undefined) {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^[1-9]\d{12}$/u.test(text)) return Number(text);
  const fields = isoTime.exec(text);
  if (!fields || !onCalendar(fields.slice(1).map((field) => field ?? "0"))) return undefined;
  const at = Date.parse(text);
  return Number.isFinite(at) ? at : undefined;
}
