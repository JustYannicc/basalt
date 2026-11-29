import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const releaseOnlyDependencies = ["dugite", "electron"];

// Only upstream's own release packaging runs these runtimes, and no workflow that prepares runs
// it, so every preparation omits them: dugite's git download only adds a GitHub fetch that can
// fail a release. "false" installs them, for packaging upstream's CLI from a prepared tree.
export function omitsReleaseDownloads() {
  const value = process.env.BASALT_CI_OMIT_RELEASE_DOWNLOADS;
  if (value === undefined || value === "" || value === "true") return true;
  if (value === "false") return false;
  throw new Error("BASALT_CI_OMIT_RELEASE_DOWNLOADS must be true or false");
}

export const checkRuntimeEnvironment = (upstream: string) => ({
  // Electron's import otherwise downloads a missing binary before returning its path.
  ELECTRON_OVERRIDE_DIST_PATH: join(upstream, "node_modules/electron/dist"),
});

export function omitReleaseLifecycles(directory: string) {
  const manifestPath = join(directory, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  if (!releaseOnlyDependencies.some((name) => Object.hasOwn(dependencies, name))) return;
  if (!Array.isArray(manifest.trustedDependencies))
    throw new Error("Release-download policy requires explicit trusted dependencies");
  const retained = (dependencies: string[]) =>
    dependencies.filter((name) => !releaseOnlyDependencies.includes(name));
  manifest.trustedDependencies = retained(manifest.trustedDependencies);
  const lockPath = join(directory, "bun.lock");
  const lock = readFileSync(lockPath, "utf8");
  let matched = false;
  const updated = lock.replace(/("trustedDependencies":\s*)\[([^\]]*)\]/, (_, prefix, entries) => {
    matched = true;
    const dependencies = JSON.parse(`[${entries.replace(/,\s*$/, "")}]`);
    return prefix + JSON.stringify(retained(dependencies));
  });
  if (!matched) throw new Error("Release-download policy requires locked trusted dependencies");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(lockPath, updated);
}
