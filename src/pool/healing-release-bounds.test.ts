import assert from "node:assert/strict";
import { test } from "node:test";
import * as timing from "./runtime-slots/forced-restart-timing.ts";
import { readinessCommandSeconds, readinessWaitMs } from "./readiness-budget.ts";
import { poolLifecycle } from "./lifecycle.ts";
import { policyHealthLeaseMs } from "./runtime-health.ts";
import { probeBudgetMs } from "./availability.ts";
import { legacyRestartReplyMs, recoveryReplyMarginMs } from "./runtime-recovery.ts";

test("a healing release's two bounds follow every part they are made of", () => {
  // Recomputed from the parts, so a part that grows while a bound stays put fails here.
  const heldStreamsHeal =
    timing.recoveryPassMs +
    Math.max(timing.unservingBoundMs, timing.leakedStreamsMs, timing.aliveRefusingMs) +
    timing.recoveryWarmMs +
    timing.readinessReadMs +
    timing.servingReadMs +
    timing.forcedStopGraceMs +
    2 * timing.exitConfirmationMs +
    timing.providerReadAllowanceMs +
    timing.runtimeStartupMs +
    timing.restartTailAllowanceMs +
    timing.recoveryPassMs;
  const acceptance = heldStreamsHeal + timing.destroyAndMembershipMs;
  const readiness = timing.controllerAdoptionMs + acceptance;
  assert.equal(timing.healingAcceptanceWithinMs, acceptance);
  assert.equal(timing.healingReadinessWithinMs, readiness);
  assert.equal(readinessWaitMs, readiness);
  assert.equal(readinessCommandSeconds * 1_000, readiness + 5_000);
  // The numbers the release notes state.
  assert.deepEqual([acceptance, readiness, readinessCommandSeconds], [711_500, 1_041_500, 1_046.5]);
});

test("a restart is given up to a person only after its slowest healthy path to ready", () => {
  // The serving total counted from the stop pass: the time before it (a recovery pass, the
  // unserving bound, the warm read) comes off, and destroy with the membership pass goes on.
  const fromStopPass =
    timing.forcedRestartServesWithinMs -
    timing.recoveryPassMs -
    timing.unservingBoundMs -
    timing.recoveryWarmMs +
    timing.destroyAndMembershipMs;
  assert.ok(timing.forcedRestartBudgetMs >= fromStopPass);
  assert.equal(timing.forcedRestartBudgetMs, 407_500);
});

test("the legacy recovery workflow's reply budget is the sum of its path's waits", () => {
  // Recomputed from the parts, so a part that grows while the budget stays put fails here; the
  // recovery reply test walks the real path at these limits, so a wait the sum misses fails there.
  assert.equal(
    legacyRestartReplyMs,
    probeBudgetMs +
      policyHealthLeaseMs +
      policyHealthLeaseMs +
      timing.forcedStopGraceMs +
      poolLifecycle.startupTimeoutMs +
      policyHealthLeaseMs +
      poolLifecycle.readinessRetryMs +
      recoveryReplyMarginMs,
  );
  assert.equal(legacyRestartReplyMs, 295_500);
});
