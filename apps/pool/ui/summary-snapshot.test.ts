import assert from "node:assert/strict";
import { test } from "node:test";
import { authorityOf, catchUp } from "./summary-snapshot.ts";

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
