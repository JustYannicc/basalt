/**
 * Gate every built Worker's startup CPU and upload size before a deploy can be rejected for them.
 *
 * Cloudflare rejects an upload whose global scope takes too long to start (`Script startup exceeded
 * CPU time limit`, code 10021) and any Worker over its size limit:
 * https://developers.cloudflare.com/workers/platform/limits/#worker-startup-time
 * https://developers.cloudflare.com/workers/platform/limits/#worker-size
 * This profiles the exact modules `npm run build` produced the way Wrangler's documented startup
 * profiler (`wrangler check startup`) does, in workerd on this machine. Local CPU is not
 * Cloudflare's, so the budgets keep a wide margin and use the median of several runs.
 *
 *   node scripts/worker-startup.ts [--runs 5] [--profiles <directory>]
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { setTimeout as sleep } from "node:timers/promises";
import {
  loadMiniflare,
  profileStartup,
  read,
  type CpuProfile,
} from "./startup-profiler/profile.ts";

/** Cloudflare's startup limit: the global scope must parse and execute within one second. */
export const startupLimitMs = 1_000;
/** A budget well under it: CI runners and Cloudflare's machines differ, and startup varies run to run. */
export const startupBudgetMs = 400;
/**
 * Workers Cloudflare has measured near its limit (Api reported 325 ms to over 1 s for one build, McpServer
 * 900 ms) get a tighter budget, so their growth fails here before a release is refused for it. Their CI
 * medians were 186–239 ms (Api) and 168–208 ms (McpServer); each budget sits about a third above the slowest.
 */
export const workerStartupBudgetMs = { Api: 325, McpServer: 300 } as const satisfies Record<
  string,
  number
>;
const firstEventSuffix = " (first event)";
// A lazy Worker's first-event measurement is its application, so it keeps that Worker's budget.
export const startupBudgetFor = (name: string): number => {
  const worker = name.endsWith(firstEventSuffix) ? name.slice(0, -firstEventSuffix.length) : name;
  return Object.hasOwn(workerStartupBudgetMs, worker)
    ? workerStartupBudgetMs[worker as keyof typeof workerStartupBudgetMs]
    : startupBudgetMs;
};
/** Cloudflare's size limit, uncompressed; there is no compressed limit. */
export const sizeLimitBytes = 64 * 1024 * 1024;
/** Fail at half of it. Upstream's own per-Worker upload budgets are far tighter. */
export const sizeBudgetBytes = sizeLimitBytes / 2;
/** The deployments' compatibility settings; they select the runtime behavior modules start under. */
const compatibility = { date: "2026-09-08", flags: ["nodejs_compat"] };
/** Workers whose rejection blocked a production deploy; the check fails if any is missing. */
export const requiredWorkers = ["Api", "Router"];
/**
 * Workers that import their application on the first event (`lazyEntrypoint` in their build).
 * Cloudflare no longer evaluates that application at upload, so this check evaluates it instead.
 */
export const firstEventWorkers = ["Api"];

/** One built Worker: its upload directory and the module Cloudflare starts. */
export interface WorkerBundle {
  readonly name: string;
  readonly directory: string;
  readonly entry: string;
  readonly modules: ReadonlyArray<string>;
}

export interface Measurement {
  readonly name: string;
  readonly bytes: number;
  readonly gzipBytes: number;
  readonly startupMs: ReadonlyArray<number>;
  /** Starts the profiler didn't demonstrably cover, retried and left out. */
  readonly inconclusive: number;
}

const listFiles = (directory: string, prefix = ""): string[] =>
  readdirSync(join(directory, prefix), { withFileTypes: true }).flatMap((item) =>
    item.isDirectory() ? listFiles(directory, join(prefix, item.name)) : [join(prefix, item.name)],
  );

/**
 * Worker builds keep the entry at the root and hashed chunks below `chunks/`. Chunks may import
 * the entry back, so the import graph has no single root. Legacy flat chunks with a capital or
 * digit in their hash remain recognizable; ambiguous root modules fail closed.
 */
export const findEntry = (modules: ReadonlyArray<string>) => {
  const entries = modules.filter(
    (file) => /^[^/]+\.js$/.test(file) && !/-(?=[\w-]{0,7}[A-Z0-9])[\w-]{8}\.js$/.test(file),
  );
  if (entries.length !== 1)
    throw new Error(`Expected one main module, found ${entries.join(", ") || "none"}`);
  return entries[0]!;
};

/**
 * The modules the main module reaches through static and dynamic imports: what the Worker uploads.
 * Build directories keep chunks from earlier builds, which are never uploaded.
 */
export const reachableModules = (
  entry: string,
  files: ReadonlyArray<string>,
  read: (module: string) => string,
) => {
  const present = new Set(files);
  const reached = new Set([entry]);
  const pending = [entry];
  for (let module = pending.pop(); module !== undefined; module = pending.pop()) {
    if (!module.endsWith(".js")) continue;
    for (const [, specifier] of read(module).matchAll(
      /\b(?:from|import)\s*\(?\s*["'`](\.\.?\/[^"'`]+)["'`]/g,
    )) {
      const target = posix.join(posix.dirname(module), specifier!);
      if (present.has(target) && !reached.has(target)) {
        reached.add(target);
        pending.push(target);
      }
    }
  }
  return [...reached].toSorted();
};

/** The application module a lazy entry imports on its first event: its one relative `import()`. */
export const firstEventModule = (bundle: WorkerBundle, read: (module: string) => string) => {
  const imported = [
    ...read(bundle.entry).matchAll(/\bimport\(\s*["'`](\.\.?\/[^"'`]+)["'`]\s*\)/g),
  ].map(([, specifier]) => posix.join(posix.dirname(bundle.entry), specifier!));
  if (imported.length !== 1 || !bundle.modules.includes(imported[0]!))
    throw new Error(
      `${bundle.name} imports its application on its first event, so its entry must import exactly one uploaded module dynamically; found ${imported.join(", ") || "none"}`,
    );
  return imported[0]!;
};

export const readBundle = (name: string, from: string): WorkerBundle => {
  // workerd names modules by absolute path.
  const directory = resolve(from);
  const files = listFiles(directory).filter((file) => !file.endsWith(".map"));
  const entry = findEntry(files);
  const modules = reachableModules(entry, files, (module) =>
    readFileSync(join(directory, module), "utf8"),
  );
  return { name, directory, entry, modules };
};

/** A deploy library module in a source map's `sources`, by its name inside the package. */
const deployLibrarySource = /(?:^|\/)node_modules\/alchemy\/(?:lib|src)\/(.+?)\.(?:[cm]?[jt]sx?)$/;
/** Rolldown writes its own runtime helpers as a chunk without a map; it holds no package code. */
const bundlerRuntime = /(?:^|\/)[^/]*rolldown-runtime[^/]*\.js$/;

/**
 * The deploy library's modules among a Worker's uploaded modules, read from each module's source
 * map. A carry that patches the library can change the bytes of every Worker listed here, so its
 * plan rows can be predicted from this list. A module whose map is missing or unreadable is named
 * apart: the list says nothing about what it holds. Never throws, so the line cannot fail the check.
 */
export const deployLibraryModules = (
  bundle: WorkerBundle,
  readMap: (map: string) => string | undefined,
) => {
  const names = new Set<string>();
  const unmapped: string[] = [];
  for (const module of bundle.modules) {
    if (!module.endsWith(".js")) continue;
    let sources: unknown;
    try {
      const map = readMap(`${module}.map`);
      if (map === undefined) {
        // Only a mapless runtime chunk is the bundler's own: one with a map is read like any other.
        if (!bundlerRuntime.test(module)) unmapped.push(module);
        continue;
      }
      sources = (JSON.parse(map) as { sources?: unknown }).sources;
    } catch {
      unmapped.push(module);
      continue;
    }
    for (const source of Array.isArray(sources) ? sources : []) {
      if (typeof source !== "string") continue;
      const name = deployLibrarySource.exec(source)?.[1];
      if (name) names.add(name);
    }
  }
  return { names: [...names].toSorted(), unmapped: unmapped.toSorted() };
};

/** One line per Worker: module names and bundle file names only, never a store path. */
export const deployLibraryLine = (
  name: string,
  { names, unmapped }: ReturnType<typeof deployLibraryModules>,
) =>
  `${name}: deploy library modules: ${names.length ? names.join(", ") : "none"}` +
  (unmapped.length ? `; no readable source map for ${unmapped.join(", ")}` : "");

/** Every Worker bundle the build wrote, keyed by its Alchemy resource ID. */
export const findBundles = (roots: ReadonlyArray<string>) => {
  const bundles = roots
    .filter((root) => existsSync(root))
    .flatMap((root) =>
      readdirSync(root, { withFileTypes: true })
        .filter((item) => item.isDirectory())
        .map((item) => readBundle(item.name, join(root, item.name))),
    )
    .toSorted((a, b) => a.name.localeCompare(b.name));
  const duplicate = bundles.find((bundle, index) => bundles[index + 1]?.name === bundle.name);
  if (duplicate) throw new Error(`Two builds wrote a Worker named ${duplicate.name}`);
  return bundles;
};

export const median = (values: ReadonlyArray<number>) => {
  if (!values.length) throw new Error("No startup measurements");
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

/** Every budget a measurement crosses, as messages; empty when it fits. */
export const violations = (measurement: Measurement) => {
  const startup = median(measurement.startupMs);
  const budget = startupBudgetFor(measurement.name);
  return [
    ...(startup > budget
      ? [
          `${measurement.name} starts in ${startup.toFixed(1)} ms of CPU (median); the budget is ${budget} ms, against Cloudflare's ${startupLimitMs} ms limit`,
        ]
      : []),
    ...(measurement.bytes > sizeBudgetBytes
      ? [
          `${measurement.name} uploads ${measurement.bytes} bytes; the budget is ${sizeBudgetBytes}, against Cloudflare's ${sizeLimitBytes} limit`,
        ]
      : []),
  ];
};

/** Every start the profiler tried was inconclusive: the Worker's cost is unknown, not low. */
export class InconclusiveStartup extends Error {}

export interface MeasureOptions {
  /** Receives each conclusive start's CPU profile. */
  readonly onProfile?: (profile: CpuProfile, run: number) => void;
  /** Profiles one start; tests replace the workerd run. */
  readonly start?: () => Promise<CpuProfile>;
  /** The module to evaluate, when it is not the entry: a lazy entry's application. */
  readonly main?: string;
  /** The first wait before retrying an inconclusive start; it doubles, to at most eight times the first. */
  readonly backoffMs?: number;
  /** Waits between attempts; tests record delays without depending on wall time. */
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

/** Attempts per counted start before a Worker's measurement is inconclusive. */
const attemptsPerRun = 4;

/** Measure a Worker over several conclusive cold starts, retrying the ones the profiler missed. */
export const measure = async (
  bundle: WorkerBundle,
  runs: number,
  options: MeasureOptions = {},
): Promise<Measurement> => {
  if (!Number.isInteger(runs) || runs < 1) throw new Error("Measure at least one start");
  const contents = new Map(
    bundle.modules.map((module) => [
      join(bundle.directory, module),
      readFileSync(join(bundle.directory, module)),
    ]),
  );
  const start =
    options.start ??
    (() =>
      profileStartup(
        bundle.name,
        join(bundle.directory, options.main ?? bundle.entry),
        contents,
        compatibility,
      ));
  const startupMs: number[] = [];
  let inconclusive = 0;
  while (startupMs.length < runs) {
    // Stop as soon as the remaining attempts can't complete the runs.
    if (runs * attemptsPerRun - inconclusive < runs)
      throw new InconclusiveStartup(
        `${bundle.name}: the profiler couldn't confirm ${inconclusive} of ${startupMs.length + inconclusive} starts, so its startup CPU is unknown`,
      );
    const profile = await start();
    const reading = read(profile);
    if (!reading.conclusive) {
      // Back off so a busy runner can settle before the next start.
      inconclusive++;
      if (runs * attemptsPerRun - inconclusive >= runs)
        await (options.sleep ?? sleep)(
          (options.backoffMs ?? 250) * 2 ** Math.min(inconclusive - 1, 3),
        );
      continue;
    }
    options.onProfile?.(profile, startupMs.length);
    startupMs.push(reading.activeMs);
  }
  const files = [...contents.values()];
  return {
    name: options.main ? `${bundle.name}${firstEventSuffix}` : bundle.name,
    bytes: files.reduce((total, file) => total + file.length, 0),
    gzipBytes: files.reduce((total, file) => total + gzipSync(file, { level: 9 }).length, 0),
    startupMs,
    inconclusive,
  };
};

const kib = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`;

export const report = (measurements: ReadonlyArray<Measurement>) =>
  [
    `Startup CPU budget ${startupBudgetMs} ms, ${Object.entries(workerStartupBudgetMs)
      .map(([name, ms]) => `${name} ${ms} ms`)
      .join(
        ", ",
      )} (Cloudflare limit ${startupLimitMs} ms); size budget ${kib(sizeBudgetBytes)} (limit ${kib(sizeLimitBytes)}).`,
    "",
    "| Worker | Uncompressed | Gzip | Startup CPU, median | Runs (ms) | Inconclusive starts retried |",
    "|---|---:|---:|---:|---|---:|",
    ...measurements.map(
      (m) =>
        `| ${m.name} | ${kib(m.bytes)} | ${kib(m.gzipBytes)} | ${median(m.startupMs).toFixed(1)} ms | ${m.startupMs.map((ms) => ms.toFixed(1)).join(", ")} | ${m.inconclusive} |`,
    ),
  ].join("\n");

if (import.meta.main) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const flag = (name: string) => {
    const index = process.argv.indexOf(name);
    return index === -1 ? undefined : process.argv[index + 1];
  };
  const runs = Number(flag("--runs") ?? 5);
  // Each run's profile opens in Chrome DevTools or VS Code, like `wrangler check startup` writes.
  const profiles = flag("--profiles");
  if (profiles) mkdirSync(profiles, { recursive: true });
  loadMiniflare();
  const bundles = findBundles([
    join(root, ".upstream/apps/hosted/cloud/.alchemy/bundles"),
    join(root, ".alchemy/bundles"),
  ]);
  const missing = requiredWorkers.filter((name) => !bundles.some((bundle) => bundle.name === name));
  if (missing.length)
    throw new Error(`Run npm run build first; missing Worker bundles: ${missing.join(", ")}`);
  const measurements: Measurement[] = [];
  const unknown: string[] = [];
  for (const bundle of bundles) {
    console.log(
      `Profiling ${bundle.name} (${relative(root, join(bundle.directory, bundle.entry))})`,
    );
    const mains = firstEventWorkers.includes(bundle.name)
      ? [
          undefined,
          firstEventModule(bundle, (module) =>
            readFileSync(join(bundle.directory, module), "utf8"),
          ),
        ]
      : [undefined];
    for (const main of mains)
      try {
        measurements.push(
          await measure(bundle, runs, {
            main,
            onProfile: (profile, run) => {
              if (profiles)
                writeFileSync(
                  join(
                    profiles,
                    `${bundle.name}${main ? "-first-event" : ""}-${run + 1}.cpuprofile`,
                  ),
                  JSON.stringify(profile),
                );
            },
          }),
        );
      } catch (error) {
        if (!(error instanceof InconclusiveStartup)) throw error;
        unknown.push(error.message);
      }
  }
  const table = report(measurements);
  console.log(`\n${table}`);
  const library = bundles.map((bundle) =>
    deployLibraryLine(
      bundle.name,
      deployLibraryModules(bundle, (map) => {
        const file = join(bundle.directory, map);
        return existsSync(file) ? readFileSync(file, "utf8") : undefined;
      }),
    ),
  );
  console.log(`\nDeploy library modules each Worker uploads:\n${library.join("\n")}`);
  if (process.env.GITHUB_STEP_SUMMARY)
    writeFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Worker startup and size\n\n${table}\n\n### Deploy library modules each Worker uploads\n\n${library.map((line) => `- ${line}`).join("\n")}\n`,
      { flag: "a" },
    );
  const failures = measurements.flatMap(violations);
  for (const failure of failures) console.error(`::error title=Worker startup budget::${failure}`);
  // Unmeasured is not within budget; it fails too, under its own title, so a rerun can tell them apart.
  for (const message of unknown)
    console.error(`::error title=Worker startup inconclusive::${message}`);
  if (failures.length || unknown.length) process.exitCode = 1;
}
