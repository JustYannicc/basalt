import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { importCompletionOperation } from "./production-ops/import-completion.ts";
import { failureReceipt, OperationFailure } from "./production-ops/failure.ts";
import { importCompletionOpsName } from "../src/pool/model-history/import-completion-ops-paths.ts";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const at = "2026-01-01T00:45:00.000000000Z";
const request = {
  poolScope: sha("pool").slice(0, 16),
  sourceScope: sha("source"),
  frozenFrom: at,
  frozenTo: at,
  afterSourceId: "0",
  upperSourceId: "3",
  verifiedRows: "3",
  manifestDigest: sha("manifest"),
  accountMappingDigest: sha("map"),
  idsDigest: sha("ids"),
};
const input = (paceSeconds: string | undefined, action = "migrate", mode = "dry-run") => ({
  target: "https://lane.test",
  signingKey: "a".repeat(64),
  action,
  mode,
  selection: importCompletionOpsName,
  request: JSON.stringify(request),
  recipient: "none",
  planSha256: "",
  go: "",
  ...(paceSeconds === undefined ? {} : { paceSeconds }),
});

/** A pool that answers two reconciling calls and then the plan. */
function pool() {
  let calls = 0;
  const fetcher = (async () => {
    calls++;
    return calls <= 2
      ? Response.json(
          { action: "dry-run", status: "reconciling", ranges: calls, totalRanges: 256 },
          { status: 202 },
        )
      : Response.json({
          action: "dry-run",
          planSha256: sha("plan"),
          reconciled: true,
          contiguous: true,
          alreadyComplete: false,
          differences: [],
          current: null,
          actual: { rows: "3", frozenFrom: at, frozenTo: at, idsDigest: request.idsDigest },
        });
  }) as typeof fetch;
  return { fetcher, calls: () => calls };
}

async function dryRun(paceSeconds: string | undefined) {
  const waits: number[] = [];
  const lines: string[] = [];
  const answer = pool();
  const plan = await importCompletionOperation(input(paceSeconds), answer.fetcher, {
    sleep: async (ms) => void waits.push(ms),
    log: (line) => void lines.push(line),
  });
  return { plan, waits, lines, calls: answer.calls() };
}

for (const [given, seconds] of [
  ["2", 2],
  ["6", 6],
  ["60", 60],
  [undefined, 6],
  ["", 6],
  ["06", 6],
] as const)
  test(`the dry run waits ${seconds} s between calls when the dispatch gives ${JSON.stringify(given)}, and says so once`, async () => {
    const { plan, waits, lines, calls } = await dryRun(given);
    assert.equal(plan.reconciled, true);
    assert.equal(calls, 3);
    assert.deepEqual(waits, [seconds * 1000, seconds * 1000]);
    assert.deepEqual(lines, [`Import completion dry run paced at ${seconds} s between calls.`]);
  });

test("a pace outside 2 to 60 whole seconds is refused before any call", async () => {
  for (const [wrong, action, mode] of [
    ..."1 0 61 600 6.5 -2 6s abc 2e1 ６".split(" ").map((value) => [value, "migrate", "dry-run"]),
    ...[" 6", "6\n", "06 ", "9".repeat(4096)].map((value) => [value, "migrate", "dry-run"]),
    ["1", "migrate", "apply"],
    ["61", "inventory", "dry-run"],
  ] as const) {
    const answer = pool();
    let caught: unknown;
    await importCompletionOperation(input(wrong, action, mode), answer.fetcher, {
      sleep: async () => {},
      log: () => {},
    }).catch((error: unknown) => (caught = error));
    assert.ok(caught instanceof OperationFailure, wrong);
    assert.equal(failureReceipt(caught.receipt)?.completion?.reason, "pace_invalid", wrong);
    assert.equal(answer.calls(), 0, wrong);
  }
});

test("only the dry run is paced: a verify neither waits nor prints the pace", async () => {
  const waits: number[] = [];
  const lines: string[] = [];
  let calls = 0;
  const fetcher = (async () => {
    calls++;
    return Response.json({ action: "verify", certificate: null, matches: false });
  }) as typeof fetch;
  const result = await importCompletionOperation(input("60", "inventory"), fetcher, {
    sleep: async (ms) => void waits.push(ms),
    log: (line) => void lines.push(line),
  });
  assert.equal(result.matches, false);
  assert.equal(calls, 1);
  assert.deepEqual(waits, []);
  assert.deepEqual(lines, []);
});

test("after a session deadline the wait is never shorter than the pace", async () => {
  for (const [pace, expected] of [
    ["2", [5_000, 2_000]],
    ["6", [6_000, 6_000]],
    ["60", [60_000, 60_000]],
  ] as const) {
    const waits: number[] = [];
    let calls = 0;
    // One 503, then the plan.
    const fetcher = (async () => {
      calls++;
      return calls === 1
        ? Response.json(
            { error: "unavailable", cause: "timeout", timeout: "total_deadline" },
            { status: 503 },
          )
        : calls === 2
          ? Response.json(
              { action: "dry-run", status: "reconciling", ranges: 1, totalRanges: 256 },
              { status: 202 },
            )
          : Response.json({
              action: "dry-run",
              planSha256: sha("plan"),
              reconciled: true,
              contiguous: true,
              alreadyComplete: false,
              differences: [],
              current: null,
              actual: { rows: "3", frozenFrom: at, frozenTo: at, idsDigest: request.idsDigest },
            });
    }) as typeof fetch;
    await importCompletionOperation(input(pace), fetcher, {
      sleep: async (ms) => void waits.push(ms),
      log: () => {},
    });
    assert.deepEqual(waits, expected, pace);
  }
});
