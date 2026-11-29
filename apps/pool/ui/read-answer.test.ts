import assert from "node:assert/strict";
import { test } from "node:test";
import type { Result } from "../index.ts";
import { afterRead, isAnswer, usageRefusal } from "./read-answer.ts";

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

const figures = { ok: true, value: "figures" } as Result<string>;

test("an answer replaces what a unit drew; a failure keeps it and says so in its own words", () => {
  const busy = failed("busy");
  assert.deepEqual(afterRead(figures, busy), { drawn: figures, failure: "m" });
  const newer = { ok: true, value: "newer" } as Result<string>;
  assert.deepEqual(afterRead(figures, newer), { drawn: newer });
  // With nothing drawn yet, the failure itself is drawn.
  assert.deepEqual(afterRead(undefined, busy), { drawn: busy, failure: "m" });
});

test("access that ended, or a code this page does not know, never keeps the figures", () => {
  for (const code of ["unauthorized", "not_owner", "not_found", "released_after_this_tab_loaded"]) {
    const answer = failed(code);
    assert.deepEqual(afterRead(figures, answer), { drawn: answer }, code);
  }
  // The pool's busy answer and the host's timeout reach the page as these statuses.
  for (const status of [503, 504, 429])
    assert.equal(afterRead(figures, usageRefusal(status, messages)).drawn, figures, `${status}`);
  assert.notEqual(afterRead(figures, usageRefusal(403, messages)).drawn, figures);
});
