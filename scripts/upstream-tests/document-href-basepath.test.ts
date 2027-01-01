import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const upstream = new URL("../../.upstream/", import.meta.url);
const source = (path: string) => readFileSync(new URL(path, upstream), "utf8");

// Carry 0835 records the document's URL in leaveOnRouteLoad (packages/dashboard-start's
// document-state.ts) when the router is created, and Start applies a base path only afterwards.
const breaks =
  "A base path makes every dashboard page end its document at load, so late boundaries hydrate from empty reads (#1749): carry 0835 records the document's URL in leaveOnRouteLoad (packages/dashboard-start document-state.ts) when the router is created, before Start applies the base path; record it after that first.";

const apps = ["apps/hosted/self-host/web", "apps/hosted/cloud/web", "apps/local/web"];
/** Where a Vite base could be set: each app's own config, and the hosted apps' shared one. */
const viteConfigs = [...apps.map((app) => `${app}/vite.config.ts`), "apps/hosted/web/vite.ts"];

test("no dashboard router is created with a base path", () => {
  for (const path of viteConfigs) {
    const vite = source(path);
    assert.doesNotMatch(vite, /\bbase\s*:/u, `${path} sets a base. ${breaks}`);
    assert.doesNotMatch(vite, /\bbasepath\b/u, `${path} sets a basepath. ${breaks}`);
  }
  for (const app of apps) {
    const scripts = JSON.stringify(JSON.parse(source(`${app}/package.json`)).scripts ?? {});
    assert.doesNotMatch(scripts, /--base\b/u, `${app}/package.json builds with --base. ${breaks}`);
    const router = source(`${app}/src/implementation/router.tsx`);
    assert.doesNotMatch(
      router,
      /\bbasepath\b/u,
      `${app} creates its router with a basepath. ${breaks}`,
    );
  }
  const start = source("packages/dashboard-start/vite.ts");
  assert.doesNotMatch(
    start,
    /\bbasepath\b|\bbase\s*:/u,
    `dashboard-start sets a base path. ${breaks}`,
  );
  assert.doesNotMatch(
    start,
    /TSS_ROUTER_BASEPATH/u,
    `dashboard-start defines Start's base path. ${breaks}`,
  );
});
