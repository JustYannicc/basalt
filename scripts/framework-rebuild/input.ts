import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

export const toolchains = {
  "ubuntu-24.04-bun-1.4.2": { runner: "ubuntu-24.04", bun: "1.4.2", checkout: "candidate" },
  "ubuntu-26.04-bun-1.4.2": { runner: "ubuntu-26.04", bun: "1.4.2", checkout: "candidate" },
  "ubuntu-24.04-bun-1.4.4": { runner: "ubuntu-24.04", bun: "1.4.4", checkout: "candidate" },
  "ubuntu-24.04-bun-1.4.4-workspace": {
    runner: "ubuntu-24.04",
    bun: "1.4.4",
    checkout: "workspace",
  },
} as const;

/**
 * The dependency store's generation name for a key. The workflow runs this controller from a copy
 * of its folder alone, after the checkout moved to the historical commit, so it carries the rule
 * itself instead of importing preparation code; a test holds it equal to preparation's own.
 */
export const generationName = (key: string) =>
  createHash("sha256").update(`dependency-generation:${key}`).digest("hex").slice(0, 32);

/**
 * The environment the rebuild runs a historical commit's commands in: the runner's, without the
 * release-download flag. Unset, each commit's own preparation picks the install its production
 * deploy made, since release workflows never set it: older sources install every lifecycle, and
 * sources from the default change on omit the release-only runtimes.
 */
export const rebuildEnvironment = (env: NodeJS.ProcessEnv) => {
  const environment = { ...env };
  delete environment.BASALT_CI_OMIT_RELEASE_DOWNLOADS;
  return environment;
};

export const sha256 = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

export function rebuildInput(env: NodeJS.ProcessEnv) {
  const commit = env.REBUILD_COMMIT ?? "";
  const toolchain = env.REBUILD_TOOLCHAIN ?? "";
  const uuid = env.REBUILD_GENERATION_UUID ?? "";
  const key = env.REBUILD_DEPENDENCY_KEY ?? "";
  const expectedFramework = env.REBUILD_EXPECTED_FRAMEWORK ?? "";
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("commit must be a full lowercase Git SHA");
  if (!Object.hasOwn(toolchains, toolchain)) throw new Error("unsupported logged toolchain");
  if (uuid && !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(uuid))
    throw new Error("generation UUID must be a logged UUID v4");
  if (key && !/^[a-f0-9]{64}$/.test(key)) throw new Error("dependency key must be a SHA-256");
  if (expectedFramework && !/^[^\s]+-[a-f0-9]{64}$/.test(expectedFramework))
    throw new Error("expected framework must be a recorded version-sha256 identity");
  // A key-named source has no UUID, so its logged key may come alone; a UUID never does.
  if (uuid && !key) throw new Error("a generation UUID needs its dependency key");
  const profile = toolchains[toolchain as keyof typeof toolchains];
  return { commit, toolchain, uuid, key, expectedFramework, ...profile };
}

export type RebuildInput = ReturnType<typeof rebuildInput>;

/**
 * Every form a historical preparation's dependency install took. The formatter wraps the call once
 * it grows, so the match allows any whitespace between arguments, a trailing comma and an assigned
 * result, but no other argument.
 */
const preparationBoundaries = [
  /(?:const \w+ = )?await installUpstreamDependencies\(\s*upstream,\s*pin\.commit(?:,\s*process\.argv\.includes\("--cache-hit-only"\))?,?\s*\);/g,
  /run\("bun", \["install", "--frozen-lockfile"\], upstream\);/g,
];

export function frameworkPreparation(source: string) {
  const boundaries = preparationBoundaries.flatMap((pattern) => [...source.matchAll(pattern)]);
  if (boundaries.length !== 1)
    throw new Error("unsupported historical dependency preparation boundary");
  const boundary = boundaries[0]!;
  // Framework packaging needs the prepared source and dependencies, before unrelated app and Worker builds.
  return source.slice(0, boundary.index + boundary[0].length) + "\n";
}

export function pinnedPreparation(source: string, input: RebuildInput) {
  const entry = 'const entry = join(upstreamCache(), "prepared", pin, key);';
  // Since #1811 a generation is named by its dependency key, so nothing is left to pin.
  if (source.includes("export const generationName = ")) {
    if (input.uuid)
      throw new Error("this source names its generation by its key; no generation UUID applies");
    return source;
  }
  const id = "const id = randomUUID();";
  if (
    !input.uuid ||
    !input.key ||
    source.split(entry).length !== 2 ||
    source.split(id).length !== 2
  )
    throw new Error("unsupported historical generation preparation");
  // Check the historical calculation before its cache lock or installer. Never replace the calculated key.
  const guard =
    `if (key !== ${JSON.stringify(input.key)}) {\n` +
    `process.stderr.write("FRAMEWORK_REBUILD_KEY_MISMATCH expected=${input.key} actual=" + key + "\\n");\n` +
    'throw new Error("Historical dependency key differs");\n}';
  return source
    .replace(entry, `${guard}\n  ${entry}`)
    .replace(id, `const id = ${JSON.stringify(input.uuid)};`);
}

export function pinPreparation(root: string, input: RebuildInput) {
  const file = join(root, "scripts/upstream-dependencies.ts");
  const entry = join(root, "scripts/prepare-upstream.ts");
  const originalEntry = readFileSync(entry, "utf8");
  const frameworkEntry = frameworkPreparation(originalEntry);
  if (!existsSync(file)) {
    if (input.uuid || input.key)
      throw new Error("direct-install source has no generation UUID or key");
    writeFileSync(entry, frameworkEntry);
    return { layout: "direct" as const, restore: () => writeFileSync(entry, originalEntry) };
  }
  const original = readFileSync(file, "utf8");
  writeFileSync(file, pinnedPreparation(original, input));
  writeFileSync(entry, frameworkEntry);
  return {
    layout: "generation" as const,
    restore: () => {
      writeFileSync(file, original);
      writeFileSync(entry, originalEntry);
    },
  };
}

/** The logged dependency key differs from the one this rebuild's preparation installed. */
export class DependencyKeyMismatch extends Error {
  // Declared fields, not parameter properties: Node's type stripping refuses those at load.
  readonly expected: string;
  readonly actual: string;
  constructor(expected: string, actual: string) {
    super("Historical dependency key differs");
    this.expected = expected;
    this.actual = actual;
  }
}

/**
 * How the installed dependencies were checked against the build being reproduced: by its logged
 * key, not at all because none was logged, or not applicable to a direct install.
 */
export type DependencyCheck = {
  readonly check: "key-verified" | "key-not-logged" | "direct-install";
  /** The key the rebuild installed, so an unverified run still names it. */
  readonly key: string;
};

export function verifyGeneration(
  root: string,
  input: RebuildInput,
  home: string,
  pin: string,
): DependencyCheck {
  const file = join(root, ".upstream/.basalt-dependencies.json");
  if (!input.uuid) {
    if (!existsSync(file)) {
      if (input.key) throw new Error("a logged dependency key needs a prepared dependency record");
      return { check: "direct-install", key: "" };
    }
    // A key-named generation needs no logged UUID; anything else is a direct install that chose one.
    const named: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (
      typeof named !== "object" ||
      named === null ||
      typeof (named as { key?: unknown }).key !== "string" ||
      typeof (named as { store?: unknown }).store !== "string" ||
      basename((named as { store: string }).store) !==
        generationName((named as { key: string }).key)
    )
      throw new Error("direct-install source unexpectedly selected a generation");
    const { key, store } = named as { key: string; store: string };
    const expected = join(home, ".cache/basalt/upstream/prepared", pin, key, "generations");
    if (realpathSync(store) !== join(expected, generationName(key)))
      throw new Error("prepared generation location differs");
    if (input.key && key !== input.key) throw new DependencyKeyMismatch(input.key, key);
    return { check: input.key ? "key-verified" : "key-not-logged", key };
  }
  const record: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (
    !record ||
    typeof record !== "object" ||
    !("key" in record) ||
    !("store" in record) ||
    record.key !== input.key ||
    typeof record.store !== "string"
  )
    throw new Error("prepared dependency identity differs");
  const expected = join(
    home,
    ".cache/basalt/upstream/prepared",
    pin,
    input.key,
    "generations",
    input.uuid,
  );
  if (realpathSync(record.store) !== expected)
    throw new Error("prepared generation location differs");
  return { check: "key-verified", key: input.key };
}
