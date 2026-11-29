import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { Effect, Exit } from "effect";
import { startEnvironment } from "../../.upstream/e2e/sdk/environment.ts";

// When a journey passes on a developer's machine, its run folders, local R2 buckets nobody has used
// for an hour and build chunks no current bundle reaches are removed. Upstream leaves this teardown
// to the caller, and each run otherwise leaves about 300 MB behind in the checkout. A red run keeps
// its run folder for diagnosis, CI keeps everything for its uploads, and nothing outside this
// checkout's own prepared upstream is ever touched.

const hour = 60 * 60_000;
const checkout = resolve(import.meta.dirname, "../..");
const entries = (directory) => {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
};
const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};
/** The newest change anywhere inside `path`, without following links. */
const newest = (path) => {
  let latest = lstatSync(path).mtimeMs;
  for (const name of entries(path)) {
    const child = join(path, name);
    const info = lstatSync(child);
    latest = Math.max(latest, info.isDirectory() ? newest(child) : info.mtimeMs);
  }
  return latest;
};

/** The local Alchemy state a cloud-target run writes, relative to the prepared upstream. */
const alchemy = (upstream) => join(upstream, "apps/hosted/cloud/.alchemy");
/** One marker per live journey process, so a run never sweeps what another may still use. */
const markers = (upstream) => join(upstream, ".local/journey-runs");
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
};
/** A marker counts while its process lives, and never longer than a journey can run. */
const live = (upstream, name) => {
  const path = join(markers(upstream), name);
  try {
    return alive(Number(name.split("-")[0])) && Date.now() - statSync(path).mtimeMs < 6 * hour;
  } catch {
    return false;
  }
};

/**
 * Chunk files no worker's main bundle reaches, directly or through other chunks, with their source
 * maps. Each build writes the chunks it needs, so these are earlier builds' leftovers. A worker
 * without a main bundle keeps every chunk. It reads names the way `reachableModules` in
 * scripts/worker-startup.ts does, without loading that profiler.
 */
export function unreferencedChunks(bundles) {
  const stale = [];
  for (const worker of entries(bundles)) {
    const chunks = join(bundles, worker, "chunks");
    const files = new Set(entries(chunks));
    const mains = entries(join(bundles, worker)).filter((name) => name.endsWith(".js"));
    if (files.size === 0 || mains.length === 0) continue;
    const reached = new Set();
    const pending = mains.map((name) => join(bundles, worker, name));
    while (pending.length) {
      const text = readFileSync(pending.pop(), "utf8");
      for (const [, name] of text.matchAll(/["'`]\.\/(?:chunks\/)?([\w.-]+\.js)["'`]/g)) {
        if (reached.has(name) || !files.has(name)) continue;
        reached.add(name);
        pending.push(join(chunks, name));
      }
    }
    for (const name of files)
      if (!reached.has(name.endsWith(".map") ? name.slice(0, -4) : name))
        stale.push(join(chunks, name));
  }
  return stale;
}

/**
 * Where cleanup may act: this checkout's own prepared upstream, a real directory with a real
 * `.local`, and the journey running inside it. A linked upstream belongs to another tree.
 */
function ownUpstream(root, upstream) {
  const own = join(root, ".upstream");
  try {
    if (lstatSync(own).isSymbolicLink() || !lstatSync(own).isDirectory()) return undefined;
    if (lstatSync(join(own, ".local")).isSymbolicLink()) return undefined;
  } catch {
    return undefined;
  }
  return real(own) === real(upstream) ? real(own) : undefined;
}

/**
 * Whether any other process has a file open in the local stage's state. A stage reading its
 * buckets keeps their metadata open; when the check itself can't answer, the stage counts as in use.
 */
export function stageInUse(
  local,
  list = (path) =>
    execFileSync("lsof", ["-t", "+D", path], {
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "ignore"],
    }),
) {
  // No stage, no buckets to keep, and no lsof complaint about a missing folder on the journey's stderr.
  if (!existsSync(local)) return false;
  let holders;
  try {
    holders = list(local);
  } catch (error) {
    // lsof exits 1 whenever some file in the tree has no holder, and still lists the ones it found.
    // Any other failure, a timeout included, can't answer.
    if (error?.status !== 1) return true;
    holders = String(error?.stdout ?? "");
  }
  return holders.split("\n").some((pid) => pid.trim() !== "" && Number(pid) !== process.pid);
}

/** This process's journeys in one checkout: every scope must end green before anything goes. */
const runs = new Map();

function register(upstream, onExit, root) {
  let run = runs.get(upstream);
  if (run) return run;
  mkdirSync(markers(upstream), { recursive: true });
  // A marker whose process died, or that outlived any journey, would switch sweeping off forever.
  for (const name of entries(markers(upstream)))
    if (!live(upstream, name)) rmSync(join(markers(upstream), name), { force: true });
  const marker = join(markers(upstream), `${process.pid}-${randomBytes(4).toString("hex")}`);
  writeFileSync(marker, "");
  run = { marker, scopes: [] };
  runs.set(upstream, run);
  onExit((code) => {
    try {
      clean(upstream, run, code, root);
    } catch {
      // Cleanup is best effort: it never changes a journey's outcome.
    }
  });
  return run;
}

function clean(upstream, run, code, root) {
  rmSync(run.marker, { force: true });
  runs.delete(upstream);
  if (code !== 0 || run.scopes.some((scope) => !scope.green)) return;
  const own = ownUpstream(root, upstream);
  if (own === undefined) return;
  const store = real(join(homedir(), ".cache", "basalt")) ?? join(homedir(), ".cache", "basalt");
  const remove = (path) => {
    try {
      const target = real(path);
      if (target?.startsWith(own + sep) && !target.startsWith(store + sep))
        rmSync(path, { recursive: true, force: true });
    } catch {
      // One stubborn entry never stops the rest.
    }
  };
  for (const scope of run.scopes) if (scope.directory) remove(scope.directory);
  // Another live journey in this checkout may be building chunks right now.
  if (entries(markers(upstream)).some((name) => live(upstream, name))) return;
  // Any run's bucket nobody has written to for an hour, and only while no other process holds a
  // file in the local stage: a live stage that writes no marker (upstream's own e2e runner or CLI,
  // `alchemy dev`, an operations proof) may still read a bucket it wrote long ago.
  const r2 = join(alchemy(upstream), "local/r2");
  if (!stageInUse(join(alchemy(upstream), "local")))
    for (const name of entries(r2).filter((name) => name.startsWith("dev_")))
      try {
        if (Date.now() - newest(join(r2, name)) > hour) remove(join(r2, name));
      } catch {}
  for (const file of unreferencedChunks(join(alchemy(upstream), "bundles"))) remove(file);
}

/**
 * `startEnvironment`, swept when the journey process exits 0 with every scope it started green.
 * Never on CI, whose steps upload run folders after the journey, and never under Bun, which can
 * report exit code 0 to the exit listener for a run that fails.
 */
export const startJourneyEnvironment = (
  input,
  start = startEnvironment,
  upstream = process.cwd(),
  onExit = (callback) => process.once("exit", callback),
  root = checkout,
) =>
  Effect.gen(function* () {
    if (process.env.CI || process.versions.bun) return yield* start(input);
    const run = register(upstream, onExit, root);
    const scope = { directory: undefined, green: false };
    run.scopes.push(scope);
    yield* Effect.addFinalizer((exit) =>
      Effect.sync(() => {
        scope.green = Exit.isSuccess(exit);
      }),
    );
    const base = yield* start(input);
    scope.directory = base.target.directory;
    return base;
  });
