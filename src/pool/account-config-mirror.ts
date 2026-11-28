import type { HomeClient } from "./control.ts";
import {
  BackendFailure,
  ControlFailure,
  object,
  unavailable,
  unavailableMessage,
  type Json,
} from "./json.ts";

const families = new Set([
  "codex",
  "claude",
  "gemini",
  "vertex",
  "xai",
  "meta",
  "openai-compatibility",
]);
const pending = new WeakMap<HomeClient, Promise<void>>();

function sorted(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    object(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)))
      : entry,
  );
}

function keys(group: Json): Json[] {
  if (!Array.isArray(group.keys) || !group.keys.every(object)) return unavailable();
  return group.keys;
}

/** Home's fresh read doesn't hold what the pool just wrote. */
export class ReadbackMismatch extends ControlFailure {
  constructor() {
    super(503, "backend_unavailable", unavailableMessage);
  }
}

/**
 * Home rebuilds a model from its own records: it adds fields (eca75d6 gives a compatible model with
 * no `thinking` default levels) and drops others, so only a model's identity is a contract. Its
 * name and alias are what an address answers for, and those stay exact.
 */
function identities(models: unknown): unknown {
  if (!Array.isArray(models)) return models;
  return models.map((model) =>
    object(model) ? { name: model.name, alias: model.alias || model.name } : model,
  );
}

/** Home keeps one model per alias, compared without case (synthesizer/config.go:602-613). */
function distinctModels(models: unknown[]): boolean {
  const aliases = models.map((model) =>
    object(model) ? String(model.alias || model.name).toLowerCase() : "",
  );
  return new Set(aliases).size === aliases.length;
}

function effective(groups: Json[], family: string): Map<string, string> {
  const compatible = family === "openai-compatibility";
  // Home rebuilds these typed keys with non-omitempty fields before exporting v8 groups.
  const defaults =
    family === "codex" || family === "claude"
      ? { "base-url": "", "proxy-url": "", models: [] }
      : {};
  const result = new Map<string, string>();
  for (const group of groups) {
    const { keys: _keys, name, ...shared } = group;
    for (const key of keys(group)) {
      if (typeof key.id !== "string" || result.has(key.id)) return unavailable();
      const overrides = Object.fromEntries(
        Object.entries(key).filter(([, value]) => value !== null),
      );
      const value: Json = { ...defaults, ...shared, ...(compatible ? { name } : {}), ...overrides };
      if (compatible && "models" in value) value.models = identities(value.models);
      result.set(key.id, sorted(value));
    }
  }
  return result;
}

async function read(home: HomeClient, path: string, signal: AbortSignal): Promise<Json[]> {
  const response = await home.response(path, { signal });
  if (response.status === 404) {
    await response.body?.cancel();
    return [];
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new BackendFailure(response.status);
  }
  const value: unknown = await response.json();
  if (!Array.isArray(value) || !value.every(object)) return unavailable();
  return value;
}

/** Home replaces a whole family. Serialize through the one client owned by the pool DO. */
function serialized(home: HomeClient, work: () => Promise<void>): Promise<void> {
  const previous = pending.get(home) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(work);
  pending.set(home, run);
  return run.finally(() => {
    if (pending.get(home) === run) pending.delete(home);
  });
}

/** Write a family whose only intended change is `reference`, then prove that from a fresh read. */
async function replaceFamily(
  home: HomeClient,
  family: string,
  reference: string,
  next: (before: Json[]) => Json[],
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const path = `/config/api-keys/${family}`;
  const before = await read(home, path, signal);
  const retained = effective(before, family);
  const groups = next(before);
  const expected = effective(groups, family);
  for (const [id, value] of retained) {
    if (id !== reference && expected.get(id) !== value) return unavailable();
  }
  if (
    retained.size !== expected.size ||
    [...expected].some(([id, value]) => retained.get(id) !== value)
  ) {
    let response: Response | undefined;
    try {
      response = await home.response(path, {
        method: "PUT",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(groups),
      });
      await response.body?.cancel();
    } catch {
      signal.throwIfAborted();
      // A lost write reply is resolved by the authoritative read below.
    }
    if (response && !response.ok) throw new BackendFailure(response.status);
  }
  const actual = effective(await read(home, path, signal), family);
  if (
    actual.size !== expected.size ||
    [...expected].some(([id, value]) => actual.get(id) !== value)
  )
    throw new ReadbackMismatch();
}

function without(groups: Json[], reference: string): Json[] {
  return groups.flatMap((group) => {
    const existing = keys(group);
    if (!existing.some((key) => key.id === reference)) return [group];
    const remaining = existing.filter((key) => key.id !== reference);
    return remaining.length ? [{ ...group, keys: remaining }] : [];
  });
}

/**
 * `proxy` is the credential's route setting from RouteAssignments; undefined keeps the host's.
 * It is written on the key so a re-mirror never drops a routed credential back to direct.
 */
export async function mirrorHomeConfig(
  home: HomeClient,
  reference: string,
  action: string,
  credential: Json,
  signal: AbortSignal,
  proxy?: string,
): Promise<void> {
  const family = credential.family;
  if (typeof family !== "string" || !families.has(family)) return unavailable();
  const compatible = family === "openai-compatibility";
  if (action === "upsert") {
    if (typeof credential.token !== "string" || !credential.token || !object(credential.group))
      return unavailable();
    const group = credential.group;
    // The node serves its built-in Claude model list for a claude key without models, so a
    // custom address with none would answer real model names from someone else's gateway.
    const unnamedGateway =
      family === "claude" &&
      typeof group["base-url"] === "string" &&
      group["base-url"] !== "" &&
      (!Array.isArray(group.models) || !group.models.length);
    if (
      "keys" in group ||
      unnamedGateway ||
      (compatible &&
        (typeof group.name !== "string" ||
          !group.name ||
          typeof group["base-url"] !== "string" ||
          !Array.isArray(group.models) ||
          !group.models.length ||
          !distinctModels(group.models)))
    )
      return unavailable();
  }
  await serialized(home, () =>
    replaceFamily(
      home,
      family,
      reference,
      (before) => {
        const next = without(before, reference);
        if (action === "upsert") {
          const key: Json = { id: reference, "api-key": credential.token as string };
          if (proxy !== undefined) key["proxy-url"] = proxy;
          next.push({ ...(credential.group as Json), keys: [key] });
        }
        return next;
      },
      signal,
    ),
  );
}

/** Every mirrored API key's current route setting, by reference. */
export async function readHomeConfigProxies(
  home: HomeClient,
  signal: AbortSignal,
): Promise<Map<string, { family: string; proxy: string }>> {
  const result = new Map<string, { family: string; proxy: string }>();
  for (const family of families) {
    const groups = await read(home, `/config/api-keys/${family}`, signal);
    for (const [id, value] of effective(groups, family)) {
      const proxy: unknown = (JSON.parse(value) as Json)["proxy-url"];
      result.set(id, { family, proxy: typeof proxy === "string" ? proxy : "" });
    }
  }
  return result;
}

/** Change one key's route setting and nothing else, proven by the same family read-back. */
export function setHomeConfigProxy(
  home: HomeClient,
  family: string,
  reference: string,
  proxy: string,
  signal: AbortSignal,
): Promise<void> {
  if (!families.has(family)) return unavailable();
  return serialized(home, () =>
    replaceFamily(
      home,
      family,
      reference,
      (before) => {
        if (!before.some((group) => keys(group).some((key) => key.id === reference)))
          return unavailable();
        return before.map((group) =>
          keys(group).some((key) => key.id === reference)
            ? {
                ...group,
                keys: keys(group).map((key) =>
                  key.id === reference ? { ...key, "proxy-url": proxy } : key,
                ),
              }
            : group,
        );
      },
      signal,
    ),
  );
}
