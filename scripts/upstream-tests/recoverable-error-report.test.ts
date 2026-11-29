import assert from "node:assert/strict";
import { test } from "node:test";
import {
  recoverableErrorHandler,
  recoverableErrorReport,
} from "../../.upstream/apps/hosted/self-host/web/src/implementation/hydration-report.ts";

// The shapes React 19.3 reports: the production message carries only the code and arguments; its
// component stack names elements and (minified) components, each line with a source location.
const minified =
  "Minified React error #418; visit https://react.dev/errors/418?args[]=HTML&args[]= for the full message or use the non-minified dev environment for full errors and additional helpful warnings.";
const componentStack = [
  "",
  "    at span (<anonymous>)",
  "    at a (<anonymous>)",
  "    at nav (<anonymous>)",
  "    at Ab (https://app.fixture.localhost:4100/assets/index-Bx1.js:12:345)",
  "    at Ab (https://app.fixture.localhost:4100/assets/index-Bx1.js:12:345)",
  "    at async https://app.fixture.localhost:4100/assets/index-Bx1.js:1:2",
  "    at RouterProvider (https://app.fixture.localhost:4100/assets/index-Bx1.js:3:21)",
].join("\n");

test("a simulated recoverable error is reported once, naming the code, the kind and where", () => {
  const reported: unknown[] = [];
  const original = new Error(minified);
  recoverableErrorHandler((error) => reported.push(error))(original, { componentStack });
  assert.equal(reported.length, 1);
  const report = reported[0] as Error;
  assert.equal(
    report.message,
    "Minified React error #418 (HTML) at span < a < nav < Ab < RouterProvider",
  );
  // The original stays as the cause, for the page's own telemetry.
  assert.equal(report.cause, original);
});

test("a development build's message keeps only the code and kind, never the page's text", () => {
  // React 19.3's development wording: no code in it, the page's own text in its diff.
  const development = [
    "Hydration failed because the server rendered text didn't match the client. As a result this tree will be regenerated on the client. This can happen if a SSR-ed Client Component used:",
    "",
    "- A server/client branch `if (typeof window !== 'undefined')`.",
    "",
    "https://react.dev/link/hydration-mismatch",
    "",
    "  <span>",
    "+   Invoice #4521",
    "-   Invoice #4522",
  ].join("\n");
  const report = recoverableErrorReport(new Error(development), "    at span (<anonymous>)");
  assert.ok(report instanceof Error);
  assert.equal(report.message, "Minified React error #418 (text) at span");
  assert.doesNotMatch(report.message, /Invoice|4521|4522|https?:/u);
  // Without a stack the report still has its one line.
  assert.equal(
    (recoverableErrorReport(new Error(minified), null) as Error).message,
    "Minified React error #418 (HTML) at an unknown component",
  );
});

test("an error React did not code is reported unchanged", () => {
  const browser = new Error("Transition was aborted because of invalid state");
  assert.equal(recoverableErrorReport(browser, null), browser);
});
