import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { planIdentityLine, unreadIdentityLine } from "./identity-line.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("a plan's identity line never fails the plan: a failed import or read prints the fixed line", async () => {
  for (const load of [
    () => Promise.reject(new Error("module not found")),
    () => {
      throw new Error("loader threw");
    },
    async () => ({
      poolWorkerIdentityLine: (): string => {
        throw new Error("revision cannot see its inputs");
      },
    }),
  ])
    assert.equal(await planIdentityLine(root, load), unreadIdentityLine);
});

test("a plan's identity line is the revision module's own line for this tree", async () => {
  const seen: string[] = [];
  const line = await planIdentityLine(root, async () => ({
    poolWorkerIdentityLine: (from) => {
      seen.push(from);
      return "Pool Worker identity: content, revision x";
    },
  }));
  assert.equal(line, "Pool Worker identity: content, revision x");
  assert.deepEqual(seen, [root]);
});
