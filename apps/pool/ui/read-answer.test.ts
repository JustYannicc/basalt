import assert from "node:assert/strict";
import { test } from "node:test";
import type { Result } from "../index.ts";
import { isAnswer, usageRefusal } from "./read-answer.ts";

const failed = (error: string) => ({ ok: false, error, message: "m" }) as Result<never>;
const messages = { forbidden: "Managers only.", failed: "Try again." };

test("a refusal answers a read; a pool that could not be reached only fails it", () => {
  assert.equal(isAnswer({ ok: true, value: 1 }), true);
  assert.equal(isAnswer(failed("unauthorized")), true, "access ended: the figures go");
  assert.equal(isAnswer(failed("history_too_large")), true, "it answers this range");
  assert.equal(isAnswer(failed("backend_unavailable")), false, "the figures stay");
  assert.equal(isAnswer(failed("history_timeout")), false);
  assert.equal(isAnswer(failed("busy")), false);
});

test("a code this bundle does not know answers the read, so figures never outlive a new refusal", () => {
  assert.equal(isAnswer(failed("released_after_this_tab_loaded")), true);
});

test("a usage route's network failure, 5xx or reload hint fails the read; an unknown status refuses it", () => {
  assert.equal(usageRefusal(403, messages).error, "unauthorized");
  const reload = usageRefusal(409, messages);
  assert.equal(isAnswer(reload), false, "the figures stay");
  assert.match(reload.message, /Reload/, "and the hint reaches the person");
  for (const status of [500, 502, 503, 504, 429])
    assert.equal(isAnswer(usageRefusal(status, messages)), false, `status ${status}`);
  for (const status of [400, 401, 404, 410, 451])
    assert.equal(isAnswer(usageRefusal(status, messages)), true, `status ${status}`);
});
