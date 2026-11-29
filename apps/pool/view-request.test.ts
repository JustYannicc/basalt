import assert from "node:assert/strict";
import { test } from "node:test";
import { viewRequest } from "./view-request.ts";

test("the page's saved-only view asks only for the saved view and reads provider views after it", () => {
  assert.deepEqual(viewRequest({ saved: true }), {
    path: "/pool?saved=only",
    providersBeside: false,
  });
  assert.deepEqual(viewRequest({ fresh: true }), {
    path: "/pool?fresh=true",
    providersBeside: true,
  });
  assert.deepEqual(viewRequest({ fresh: true, saved: true }).path, "/pool?fresh=true");
  assert.deepEqual(viewRequest({}), { path: "/pool", providersBeside: true });
});
