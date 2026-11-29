import assert from "node:assert/strict";
import { test } from "node:test";
import {
  streamReport,
  streamReportingHandler,
  streamTag,
} from "../../.upstream/apps/hosted/cloud/web/src/implementation/hydration-stream-report.ts";

const mismatch = new Error(
  "Minified React error #418; visit https://react.dev/errors/418?args[]=HTML&args[]= for the full message",
);

test("a hydration mismatch carries whether the document still streamed, as a tag and in its message", () => {
  const streaming = streamReport(mismatch, () => true);
  assert.deepEqual(streaming.tag, { name: streamTag, value: "streaming" });
  assert.match(
    (streaming.error as Error).message,
    /#418.*, reported while the document still streamed$/u,
  );
  assert.equal((streaming.error as Error).cause, mismatch);
  assert.equal((streaming.error as Error).stack, mismatch.stack, "it keeps React's stack");
  const streamed = streamReport(mismatch, () => false);
  assert.deepEqual(streamed.tag, { name: streamTag, value: "streamed" });
  assert.match(
    (streamed.error as Error).message,
    /#418.*, reported after the document had streamed$/u,
  );
});

test("a recoverable error that is not a hydration mismatch is reported untouched", () => {
  const other = new Error("Minified React error #423; visit https://react.dev/errors/423");
  const report = streamReport(other, () => true);
  assert.equal(report.error, other);
  assert.equal(report.tag, undefined);
});

test("the handler never throws into React: a broken streaming source reports the error as it came", () => {
  const reported: unknown[] = [];
  const handle = streamReportingHandler(
    (error) => reported.push(error),
    (_tag, run) => run(),
    () => {
      throw new Error("no document state");
    },
  );
  assert.doesNotThrow(() => handle(mismatch, {}));
  assert.deepEqual(reported, [mismatch]);
});

test("the handler reports a mismatch once inside its tag's scope, and once as it came if the scope fails", () => {
  const reported: unknown[] = [];
  const tags: unknown[] = [];
  const tagged = streamReportingHandler(
    (error) => reported.push(error),
    (tag, run) => {
      tags.push(tag);
      run();
    },
    () => true,
  );
  tagged(mismatch, {});
  assert.deepEqual(tags, [{ name: streamTag, value: "streaming" }]);
  assert.equal(reported.length, 1);
  assert.match((reported[0] as Error).message, /still streamed$/u);
  reported.length = 0;
  const failing = streamReportingHandler(
    (error) => reported.push(error),
    () => {
      throw new Error("scope unavailable");
    },
    () => false,
  );
  assert.doesNotThrow(() => failing(mismatch, {}));
  assert.deepEqual(reported, [mismatch]);
});

test("a scope that fails after reporting does not report the mismatch twice", () => {
  const reported: unknown[] = [];
  const handle = streamReportingHandler(
    (error) => reported.push(error),
    (_tag, run) => {
      run();
      throw new Error("scope closed badly");
    },
    () => true,
  );
  assert.doesNotThrow(() => handle(mismatch, {}));
  assert.equal(reported.length, 1);
  assert.match((reported[0] as Error).message, /still streamed$/u);
});

test("a report that throws never throws into React, and its failure is recorded with the error", () => {
  const down = new Error("reporter down");
  const other = new Error("Minified React error #423");
  const recorded: unknown[][] = [];
  const handle = (tagged: (tag: unknown, run: () => void) => void) =>
    streamReportingHandler(
      () => {
        throw down;
      },
      tagged,
      () => false,
      (failure, error) => recorded.push([failure, error]),
    );
  const inScope = handle((_tag, run) => run());
  assert.doesNotThrow(() => inScope(mismatch, {}));
  assert.doesNotThrow(() => inScope(other, {}));
  // The scope fails before reporting, and the fallback report fails too.
  const scopeDown = handle(() => {
    throw new Error("scope unavailable");
  });
  assert.doesNotThrow(() => scopeDown(mismatch, {}));
  assert.equal(recorded.length, 3);
  assert.ok(recorded.every(([failure]) => failure === down));
  assert.match((recorded[0]![1] as Error).message, /reported after the document had streamed$/u);
  assert.equal(recorded[1]![1], other);
  assert.equal(recorded[2]![1], mismatch, "the fallback reports the error as it came");
});

test("a mismatch is recognised by React's error page and by its development message too", () => {
  const page = new Error("Hydration mismatch, see https://react.dev/errors/418?args[]=text");
  const development = new Error(
    "Hydration failed because the server rendered text didn't match the client.",
  );
  assert.equal(streamReport(page, () => true).tag?.value, "streaming");
  assert.equal(streamReport(development, () => false).tag?.value, "streamed");
});
