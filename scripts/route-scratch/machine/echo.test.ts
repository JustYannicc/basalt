import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// The stand-in's own tests are Python's, since it runs on the machine as plain Python; this runs
// them with the scratch suite so CI needs no separate step for them.
test("the stand-in provider passes its own tests", () => {
  const file = fileURLToPath(new URL("./test_echo.py", import.meta.url));
  const run = spawnSync("python3", ["-I", file], { encoding: "utf8", timeout: 120_000 });
  assert.equal(run.error, undefined, "python3 could not run");
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stderr, /\nOK(?: \(skipped=\d+\))?\n?$/u);
});
