import assert from "node:assert/strict";
import { test } from "node:test";
import { deployLibraryLine, deployLibraryModules, type WorkerBundle } from "../worker-startup.ts";

const store =
  "../../../node_modules/.bun/alchemy@2.0.0-beta.80+0123456789abcdef/node_modules/alchemy";
const bundle = (modules: string[]): WorkerBundle => ({
  name: "AppDomainController",
  directory: "/bundles/AppDomainController",
  entry: modules[0]!,
  modules,
});
const maps = (entries: Record<string, string[]>) => (map: string) =>
  map in entries ? JSON.stringify({ version: 3, sources: entries[map] }) : undefined;

test("a Worker's line names every deploy library module its uploaded modules map to", () => {
  const read = maps({
    "worker.js.map": ["../../../src/app-domains.ts", `${store}/lib/Plan.js`],
    // A chunk the entry imports counts as much as the entry does.
    "chunks/apply-1a2b3c4d.js.map": [
      `${store}/lib/Apply.js`,
      `${store}/lib/Cloudflare/DNS/Record.js`,
    ],
  });
  const found = deployLibraryModules(bundle(["worker.js", "chunks/apply-1a2b3c4d.js"]), read);
  assert.deepEqual(found, { names: ["Apply", "Cloudflare/DNS/Record", "Plan"], unmapped: [] });
  const line = deployLibraryLine("AppDomainController", found);
  assert.equal(
    line,
    "AppDomainController: deploy library modules: Apply, Cloudflare/DNS/Record, Plan",
  );
  // Names only: the store path and its hash never reach the line.
  assert.doesNotMatch(line, /node_modules|\.bun|alchemy@|0123456789abcdef/);
});

test("a Worker that reaches none says none, and a module without a readable map is named apart", () => {
  const none = deployLibraryModules(
    bundle(["worker.js", "chunks/worker-rolldown-runtime-1a2b3c4d.js"]),
    maps({ "worker.js.map": ["../../../src/site.ts"] }),
  );
  // The bundler's own runtime chunk has no map and holds no package code.
  assert.equal(deployLibraryLine("Site", none), "Site: deploy library modules: none");
  const partial = deployLibraryModules(
    bundle(["worker.js", "chunks/lost-9z8y7x6w.js", "chunks/broken-1q2w3e4r.js"]),
    (map) =>
      map === "worker.js.map"
        ? JSON.stringify({ sources: [`${store}/lib/Util/data.js`] })
        : map === "chunks/broken-1q2w3e4r.js.map"
          ? "{ truncated"
          : undefined,
  );
  assert.equal(
    deployLibraryLine("PoolWorker", partial),
    "PoolWorker: deploy library modules: Util/data; no readable source map for chunks/broken-1q2w3e4r.js, chunks/lost-9z8y7x6w.js",
  );
  // A runtime-named chunk that has a map is read like any other module.
  const runtimeWithMap = deployLibraryModules(
    bundle(["worker.js", "chunks/worker-rolldown-runtime-1a2b3c4d.js"]),
    (map) =>
      map === "chunks/worker-rolldown-runtime-1a2b3c4d.js.map"
        ? JSON.stringify({ sources: [`${store}/lib/Plan.js`, { toString: 1 }, 7] })
        : map === "worker.js.map"
          ? JSON.stringify({ sources: [] })
          : undefined,
  );
  assert.deepEqual(runtimeWithMap, { names: ["Plan"], unmapped: [] });
  // A map that cannot be read counts as unreadable instead of failing the check.
  const throwing = deployLibraryModules(bundle(["worker.js"]), () => {
    throw new Error("EACCES");
  });
  assert.deepEqual(throwing, { names: [], unmapped: ["worker.js"] });
});
