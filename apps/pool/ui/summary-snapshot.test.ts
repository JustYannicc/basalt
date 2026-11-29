import assert from "node:assert/strict";
import { test } from "node:test";
import { authorityOf, capacityOnly, catchUp, combinable } from "./summary-snapshot.ts";

const version = (membership: string, usage: string) =>
  [`membership:*=${membership}`, `pool-usage:app_a=${usage}`, "session:*=1"].join("\n");

test("summary and capacity read under the same members agree; usage alone is not an authority change", () => {
  assert.equal(authorityOf(version("1", "4")), authorityOf(version("1", "9")));
  assert.notEqual(authorityOf(version("1", "4")), authorityOf(version("2", "4")));
});

test("parts read at different versions catch up at once across a member change, and once usage settles otherwise", () => {
  assert.equal(catchUp([version("1", "4"), version("1", "4")]), undefined, "they agree");
  assert.equal(catchUp([version("1", "4"), version("1", "9")]), "settle", "only usage moved");
  assert.equal(catchUp([version("1", "4"), version("2", "4")]), "now", "a member was added");
  assert.equal(catchUp([version("1", "4"), version("2", "9")]), "now", "both moved");
});

test("capacity is shown beside a summary only when both saw the same members and accounts", () => {
  assert.equal(combinable(version("1", "4"), version("1", "9")), true, "usage alone differs");
  assert.equal(combinable(version("1", "4"), version("2", "4")), false, "a member was added");
  assert.equal(combinable(undefined, version("2", "4")), true, "nothing to compare yet");
});

test("capacity is read on its own only beside the summary on screen, at the heads it was read at, with no load running", () => {
  assert.equal(capacityOnly(version("1", "4"), version("1", "4"), false), true);
  assert.equal(capacityOnly(version("1", "4"), version("2", "4"), false), false, "members moved");
  assert.equal(capacityOnly(version("1", "4"), version("1", "9"), false), false, "usage moved");
  assert.equal(capacityOnly(undefined, version("1", "4"), false), false, "no summary on screen");
  assert.equal(
    capacityOnly(version("1", "4"), version("1", "4"), true),
    false,
    "a load is running",
  );
});
