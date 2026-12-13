import assert from "node:assert/strict";
import { test } from "node:test";
import {
  recoverableErrorHandler,
  recoverableErrorReport,
} from "../../.upstream/apps/hosted/self-host/web/src/implementation/hydration-report.ts";

const mismatch = new Error(
  "Minified React error #418; visit https://react.dev/errors/418?args[]=HTML&args[]= for the full message",
);
const stack = "\n    at span (<anonymous>)\n    at nav (<anonymous>)";

test("a hydration report says whether the document was still streaming its values", () => {
  const message = (streaming: boolean | undefined) =>
    (recoverableErrorReport(mismatch, stack, streaming) as Error).message;
  assert.equal(
    message(true),
    "Minified React error #418 (HTML) at span < nav, while the document still streamed",
  );
  assert.equal(
    message(false),
    "Minified React error #418 (HTML) at span < nav, after the document had streamed",
  );
  assert.equal(message(undefined), "Minified React error #418 (HTML) at span < nav");
});

test("the handler asks whether the document still streams when the error happens", () => {
  const reported: unknown[] = [];
  let streaming = true;
  const handle = recoverableErrorHandler(
    (error) => reported.push(error),
    () => streaming,
  );
  handle(mismatch, { componentStack: stack });
  streaming = false;
  handle(mismatch, { componentStack: stack });
  assert.deepEqual(
    reported.map((error) => (error as Error).message.split(", ").at(-1)),
    ["while the document still streamed", "after the document had streamed"],
  );
  // An error React did not code is still reported unchanged.
  const plain = new Error("boom");
  handle(plain, { componentStack: stack });
  assert.equal(reported.at(-1), plain);
});
