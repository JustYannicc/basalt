import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * What the App tab draws of usage and capacity comes from `summaryShown` alone. These are the
 * seams a second deciding path would need: importing the read model, or reading a part itself.
 */
const here = new URL(".", import.meta.url);
const sources = readdirSync(here)
  .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
  .map((name) => ({ name, text: readFileSync(new URL(name, here), "utf8") }));

const callers = (pattern: RegExp) =>
  sources.filter((source) => pattern.test(source.text)).map((source) => source.name);

test("only the summary controller and its hook import the read model's values", () => {
  // `import type` names a shape and decides nothing.
  const importers = callers(/^(?:import|export) (?!type )[^;]*from "\.\/summary-draw\.ts"/m);
  assert.deepEqual(importers.sort(), ["summary-controller.ts", "summary-data.ts"]);
});

test("only the controllers read the parts the page draws, beside two reads of their own", () => {
  assert.deepEqual(callers(/\bapi\.(?:capacity|personalOverview|view)\(/).sort(), [
    "pool-view-controller.ts",
    "summary-controller.ts",
  ]);
  // The import page asks the summary for its earliest usage; it draws no part of the summary.
  assert.deepEqual(callers(/\bapi\.summary\(/).sort(), [
    "import-boundary.tsx",
    "summary-controller.ts",
  ]);
  // Per-account rows are their own read, pinned to the bounds the summary was drawn for.
  assert.deepEqual(callers(/\bapi\.series\(/).sort(), [
    "import-boundary.tsx",
    "summary-accounts.tsx",
  ]);
});

test("the capacity panel decides nothing about whether capacity could be read", () => {
  const panel = sources.find((source) => source.name === "enough-accounts-view.tsx");
  assert.ok(panel);
  assert.doesNotMatch(panel.text, /\bfailed\b/, "it draws the capacity summaryShown gives it");
});
