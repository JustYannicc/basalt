import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { readPatchManifest } from "./releases/patches.ts";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root));
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test("pool carries bind the exact source, patch bytes and manual retirement proof", () => {
  const registry = readPatchManifest(fileURLToPath(root));
  assert.ok(registry.pool_carries);
  const bytes = read(registry.pool_carries.manifest);
  assert.equal(digest(bytes), registry.pool_carries.content_sha256);
  const sources = JSON.parse(bytes.toString());
  const releases = JSON.parse(read("containers/pool/releases.json").toString());
  const files: string[] = [];
  for (const name of ["home", "node"]) {
    const artifact = sources.artifacts[name],
      release = releases.artifacts[name];
    assert.equal(artifact.commit, release.commit);
    assert.equal(artifact.repository, release.repository);
    assert.match(artifact.sha256, /^[a-f0-9]{64}$/);
    for (const patch of artifact.patches) {
      assert.match(patch.identity, /^[a-z][a-z0-9-]+$/);
      assert.match(patch.file, /^[a-zA-Z0-9_.-]+\.patch$/);
      assert.equal(digest(read(`containers/pool/patches/${patch.file}`)), patch.sha256);
      assert.equal(patch.retirement.mode, "manual");
      if (patch.identity === "cliproxy-home-single-line-log-records") {
        assert.equal(name, "home");
        assert.match(
          patch.retirement.requires,
          /escapes embedded CR and LF after formatting all log fields/,
        );
        assert.match(patch.retirement.requires, /exactly one physical line per record/);
        assert.match(
          patch.retirement.requires,
          /formatter and real-child snapshot\/exit-receipt injection regressions/,
        );
        assert.match(patch.retirement.requires, /without changing request handling/);
      } else if (patch.identity === "cliproxy-home-conditional-deletion") {
        assert.equal(name, "home");
        assert.match(
          patch.retirement.requires,
          /conditional credential and membership deletion routes/,
        );
        assert.match(
          patch.retirement.requires,
          /approved PostgreSQL full-row checksum under the mutation lock/,
        );
        assert.match(patch.retirement.requires, /refuse stale rows without deletion/);
        assert.match(
          patch.retirement.requires,
          /refresh-race and unchanged-row deletion regressions/,
        );
      } else if (patch.identity === "cliproxy-home-bounded-db-pool") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0284-home-db-pool.patch");
        assert.match(patch.retirement.requires, /validated connection limits/);
        assert.match(patch.retirement.requires, /config apply and liveness/);
        assert.match(patch.retirement.requires, /direct transport and advisory locks/);
        assert.match(patch.retirement.requires, /pool wait counters/);
      } else if (patch.identity === "cliproxy-home-transaction-schema-owner") {
        assert.equal(name, "home");
        assert.match(patch.retirement.requires, /stable schema owner/);
        assert.match(patch.retirement.requires, /commit and rollback/);
        assert.match(patch.retirement.requires, /multi-process shared-budget/);
      } else if (patch.identity === "cliproxy-home-quota-collection-signals") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0459-home-quota-collection-signals.patch");
        assert.match(patch.retirement.requires, /one bounded metadata-only record/);
        assert.match(
          patch.retirement.requires,
          /returned vendor window field paths and durations before parsing/,
        );
        assert.match(patch.retirement.requires, /actual collector, omitted and unusable window/);
        assert.match(patch.retirement.requires, /real-child container stdout/);
      } else if (patch.identity === "cliproxy-home-collection-field-presence") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0477-home-collection-field-presence.patch");
        assert.match(patch.retirement.requires, /independently of logs/);
        assert.match(patch.retirement.requires, /authenticated pool view/);
        assert.match(patch.retirement.requires, /without response bodies, amounts or credentials/);
      } else if (patch.identity === "cliproxy-home-xai-device") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0399-home-xai-device.patch");
        assert.match(patch.retirement.requires, /xAI device authorization/);
        assert.match(patch.retirement.requires, /keeps device secrets server-side/);
        assert.match(patch.retirement.requires, /provider expiry and cancellation/);
        assert.match(patch.retirement.requires, /atomic exact-ID completion receipt/);
        assert.match(
          patch.retirement.requires,
          /expiry, denial, pending, slow-down and cancellation regressions/,
        );
      } else if (patch.identity === "cliproxy-home-xai-quota-client-version") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0458-home-xai-quota-client-version.patch");
        assert.match(patch.retirement.requires, /supported Grok CLI client version/);
        assert.match(patch.retirement.requires, /both subscription billing reads/);
        assert.match(patch.retirement.requires, /HTTP 426 rejection/);
        assert.match(
          patch.retirement.requires,
          /unchanged credential, permission, rate-limit and outage classification/,
        );
      } else if (patch.identity === "cliproxy-home-xai-collection-diagnostic") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0490-home-xai-collection-diagnostic.patch");
        assert.match(
          patch.retirement.requires,
          /monthly and weekly source-field flags tied to collector invocation time/,
        );
        assert.match(
          patch.retirement.requires,
          /forced claim refusal and vendor completion persistence/,
        );
        assert.match(
          patch.retirement.requires,
          /field-shape, privacy, real-collector, lease-loss, write-failure and management-detail regressions/,
        );
        assert.match(
          patch.retirement.requires,
          /pool-owned persistence through the existing authenticated view/,
        );
        assert.match(patch.retirement.requires, /same-attempt completion ordering/);
        assert.match(patch.retirement.requires, /without response bodies, amounts or credentials/);
        assert.match(
          patch.retirement.requires,
          /without changing Home database models or versions/,
        );
      } else if (patch.identity === "cliproxy-home-xai-optional-quota-fields") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0497-home-xai-optional-quota-fields.patch");
        assert.match(
          patch.retirement.requires,
          /omitted weekly percentages and on-demand usage as not reported/,
        );
        assert.match(patch.retirement.requires, /never infers zero/);
        assert.match(patch.retirement.requires, /rejects present invalid optional values/);
        assert.match(
          patch.retirement.requires,
          /observed-shape, explicit-zero, alias, malformed-value, retained-window and real-collector regressions/,
        );
        assert.match(
          patch.retirement.requires,
          /without changing Home database models or versions/,
        );
      } else if (patch.identity === "cliproxy-home-xai-grok-pro-entitlement") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0511-home-xai-grok-pro-entitlement.patch");
        assert.match(patch.retirement.requires, /recognizes the GrokPro paid subscription tier/);
        assert.match(patch.retirement.requires, /numeric weekly and product percentages/);
        assert.match(
          patch.retirement.requires,
          /closed malformed, missing, ambiguous, non-string or unknown-tier/,
        );
        assert.match(patch.retirement.requires, /fixed field-type flags only/);
        assert.match(
          patch.retirement.requires,
          /real-collector, unknown-profile and free-profile regressions/,
        );
        assert.match(
          patch.retirement.requires,
          /without changing Home database models or versions/,
        );
      } else if (patch.identity === "cliproxy-home-xai-healthy-unmetered") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0500-home-xai-healthy-unmetered.patch");
        assert.match(patch.retirement.requires, /monthly and weekly quota omissions/);
        assert.match(patch.retirement.requires, /healthy unmetered collections/);
        assert.match(patch.retirement.requires, /present invalid values and real request errors/);
        assert.match(patch.retirement.requires, /authoritative omission replaces old measurements/);
        assert.match(
          patch.retirement.requires,
          /without changing Home database models or versions/,
        );
      } else if (patch.identity === "cliproxy-home-xai-subscription-quota") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0469-home-xai-subscription-quota.patch");
        assert.match(patch.retirement.requires, /remove when the pin moves to ≥ v1\.1\.8/);
        assert.match(patch.retirement.requires, /paid omitted-zero, free\/unknown-profile/);
        assert.match(patch.retirement.requires, /retained-window, supported-client/);
        assert.match(
          patch.retirement.requires,
          /metadata-only collection regressions pass on the new pin/,
        );
      } else if (
        patch.identity === "cliproxy-home-usage-credits" ||
        patch.identity === "cliproxy-node-usage-credit-routing"
      ) {
        assert.equal(
          patch.file,
          name === "home"
            ? "0506-home-usage-credits.patch"
            : "0647-node-usage-credit-routing.patch",
        );
        assert.match(
          patch.retirement.requires,
          /pool-owned policy and plan-before-affinity selection/,
        );
        assert.match(patch.retirement.requires, /never-policy and retained WebSocket turn proofs/);
        assert.match(
          patch.retirement.requires,
          /preserves existing schema rows through additive upgrades/,
        );
      } else if (
        patch.identity === "cliproxy-home-dispatch-timing" ||
        patch.identity === "cliproxy-node-dispatch-timing"
      ) {
        const home = patch.identity === "cliproxy-home-dispatch-timing";
        assert.equal(name, home ? "home" : "node");
        assert.equal(
          patch.file,
          home ? "0509-home-dispatch-timing.patch" : "0512-node-dispatch-timing.patch",
        );
        assert.match(patch.retirement.requires, /same closed stage timings/);
        assert.match(
          patch.retirement.requires,
          /success, failure, privacy, duration-bound and real-child projection regressions/,
        );
        assert.match(patch.retirement.requires, /without changing dispatch behavior/);
      } else if (
        patch.identity === "cliproxy-home-dispatch-timing-trailer" ||
        patch.identity === "cliproxy-node-dispatch-timing-header"
      ) {
        const home = patch.identity === "cliproxy-home-dispatch-timing-trailer";
        assert.equal(name, home ? "home" : "node");
        assert.equal(
          patch.file,
          home
            ? "0515-home-dispatch-timing-trailer.patch"
            : "0516-node-dispatch-timing-header.patch",
        );
        assert.match(patch.retirement.requires, /opt-in primary dispatch reply/);
        assert.match(patch.retirement.requires, /bounded closed timing transport/);
        assert.match(patch.retirement.requires, /failure fencing, legacy compatibility/);
        assert.match(
          patch.retirement.requires,
          /synthetic-provider response proof through Worker logs/,
        );
        assert.match(patch.retirement.requires, /without exposing diagnostic headers to clients/);
      } else if (patch.identity === "cliproxy-home-funding-read") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0519-home-funding-read.patch");
        assert.match(patch.retirement.requires, /one authoritative SQL statement/);
        assert.match(
          patch.retirement.requires,
          /old-result parity, soft deletion, expiry and missing-data semantics/,
        );
        assert.match(
          patch.retirement.requires,
          /PostgreSQL concurrent-update and query-budget proof/,
        );
        assert.match(
          patch.retirement.requires,
          /Admission and management loaders remain unchanged/,
        );
      } else if (patch.identity === "cliproxy-home-reset-aware-selection") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0522-home-reset-aware-selection.patch");
        assert.match(patch.retirement.requires, /eligible sticky and parent sessions/);
        assert.match(patch.retirement.requires, /account-wide weekly reset/);
        assert.match(
          patch.retirement.requires,
          /model limits as eligibility gates and credits last/,
        );
        assert.match(patch.retirement.requires, /reversible per-pool balanced selection/);
        assert.match(patch.retirement.requires, /retained v14 data additively/);
        assert.match(
          patch.retirement.requires,
          /admission, privacy, policy and repeated-boot regressions/,
        );
      } else if (patch.identity === "cliproxy-home-scoped-limits-resets") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0526-home-scoped-limits-resets.patch");
        assert.match(patch.retirement.requires, /generic model weekly windows/);
        assert.match(
          patch.retirement.requires,
          /kind, scope, count, expiry and normalized effects/,
        );
        assert.match(patch.retirement.requires, /retained snapshots and management reads/);
        assert.match(patch.retirement.requires, /default-off bounded diagnostic discovery/);
        assert.match(patch.retirement.requires, /no reset redemption/);
      } else if (patch.identity === "cliproxy-home-incremental-usage") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0539-home-incremental-usage.patch");
        assert.match(patch.retirement.requires, /narrow exact timestamp\/string-ID summary pages/);
        assert.match(
          patch.retirement.requires,
          /transactional late-commit and attribution-repair pending work/,
        );
        assert.match(patch.retirement.requires, /token-fenced acknowledgement/);
        assert.match(patch.retirement.requires, /exact portable queue restoration/);
        assert.match(patch.retirement.requires, /retained v15 rows without legacy normalization/);
        assert.match(
          patch.retirement.requires,
          /concurrent startup, interrupted-index repair and old-writer compatibility/,
        );
        assert.match(patch.retirement.requires, /strict native schema activation barrier/);
      } else if (patch.identity === "cliproxy-home-native-database-migrate") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0546-home-native-database-migrate.patch");
        assert.equal(
          artifact.patches[artifact.patches.indexOf(patch) - 1]?.identity,
          "cliproxy-home-incremental-usage",
        );
        assert.match(patch.retirement.requires, /native one-shot database migration/);
        assert.match(patch.retirement.requires, /no-database schema info/);
        assert.match(
          patch.retirement.requires,
          /read-only schema checks covering the exact schema marker and all required indexes/,
        );
        assert.match(
          patch.retirement.requires,
          /no-op when schema and all required indexes are ready/,
        );
        assert.match(patch.retirement.requires, /index completion when schema is already current/);
        assert.match(patch.retirement.requires, /newer schema and wrong-definition refusal/);
        assert.match(
          patch.retirement.requires,
          /cancellation, retained rows and readiness with one connection/,
        );
        assert.match(patch.retirement.requires, /without raising connection budgets/);
        assert.match(
          patch.retirement.requires,
          /Exit before lifecycle, repository, provider, listener or maintenance startup/,
        );
        assert.match(
          patch.retirement.requires,
          /bounded JSON without secrets or native diagnostics/,
        );
        assert.match(
          patch.retirement.requires,
          /actual PostgreSQL migration, rollback, concurrent startup and read-only repeated-no-op regressions/,
        );
      } else if (patch.identity === "cliproxy-home-idle-control") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0549-home-idle-control.patch");
        assert.match(patch.retirement.requires, /one atomic statement/);
        assert.match(patch.retirement.requires, /membership-before-Home locks/);
        assert.match(patch.retirement.requires, /post-lock database time/);
        assert.match(patch.retirement.requires, /three-second heartbeat\/five-second cancellation/);
        assert.match(patch.retirement.requires, /database-free process-health endpoint/);
        assert.match(patch.retirement.requires, /without delaying child-exit recovery/);
      } else if (patch.identity === "node-usage-api-shape") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0554-node-usage-api-shape.patch");
        assert.match(patch.retirement.requires, /allowlisted canonical API paths/);
        assert.match(patch.retirement.requires, /detached context/);
        assert.match(
          patch.retirement.requires,
          /omits arbitrary paths and all other request metadata/,
        );
        assert.match(
          patch.retirement.requires,
          /context, queue publication and fresh Home-capture regressions/,
        );
      } else if (patch.identity === "cliproxy-home-idle-events") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0555-home-idle-events.patch");
        assert.match(patch.retirement.requires, /one statement with fresh membership authority/);
        assert.match(patch.retirement.requires, /post-lock database time/);
        assert.match(patch.retirement.requires, /concurrent-attempt snapshot guard/);
        assert.match(
          patch.retirement.requires,
          /cold, multipart, invalid, replay and stale-revision behavior/,
        );
        assert.match(patch.retirement.requires, /exact Home incarnations in one locked statement/);
        assert.match(
          patch.retirement.requires,
          /semantic node changes with bounded nonempty retention refresh/,
        );
        assert.match(patch.retirement.requires, /no empty periodic writes/);
        assert.match(patch.retirement.requires, /without a schema or lease change/);
      } else if (patch.identity === "cliproxy-node-terminal-request-id") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0648-node-terminal-request-id.patch");
        assert.match(
          patch.retirement.requires,
          /validated per-request terminal correlation identities/,
        );
        assert.match(
          patch.retirement.requires,
          /independent trace and billing execution identities/,
        );
        assert.match(patch.retirement.requires, /metadata-only reporting/);
        assert.match(patch.retirement.requires, /privacy and model-drain regressions/);
      } else if (patch.identity === "cliproxy-node-model-drain") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0574-node-model-drain.patch");
        assert.match(patch.retirement.requires, /exact-length read receipts/);
        assert.match(patch.retirement.requires, /unbuffered private input handoff/);
        assert.match(
          patch.retirement.requires,
          /raw Responses compatibility and no inference replay/,
        );
      } else if (patch.identity === "cliproxy-home-quota-deadline") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0572-home-quota-deadline.patch");
        assert.match(patch.retirement.requires, /forecast-paced quota deadlines/);
        assert.match(patch.retirement.requires, /retained smooth weighted credits/);
        assert.match(patch.retirement.requires, /fallback and affinity safety, admission retry/);
        assert.match(patch.retirement.requires, /bounded private decision evidence/);
        assert.match(patch.retirement.requires, /current read-only snapshots/);
        assert.match(patch.retirement.requires, /staggered-reset availability/);
        assert.match(patch.retirement.requires, /independent capacity-shortfall classification/);
        assert.match(patch.retirement.requires, /public pool API/);
        assert.match(patch.retirement.requires, /without exposing uninspectable account facts/);
      } else if (patch.identity === "home-summary-service-tier") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0594-home-summary-service-tier.patch");
        assert.match(patch.retirement.requires, /service-tier/);
        assert.match(patch.retirement.requires, /unknown/);
        assert.match(patch.retirement.requires, /privacy/);
      } else if (patch.identity === "cliproxy-node-model-lifetime") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0593-node-model-lifetime.patch");
        assert.match(patch.retirement.requires, /private single-use connection completion channel/);
        assert.match(patch.retirement.requires, /binds the actual model socket/);
        assert.match(
          patch.retirement.requires,
          /preserves unmarked raw frames and public subprotocols/,
        );
        assert.match(
          patch.retirement.requires,
          /closes the data socket if completion becomes uncertain/,
        );
        assert.match(
          patch.retirement.requires,
          /normal, client, upstream, revocation, duplicate-claim and draining-retirement regressions/,
        );
        assert.match(patch.retirement.requires, /without inference replay or a byte-lifetime cap/);
      } else if (patch.identity === "cliproxy-node-no-postwrite-replay") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0649-node-no-postwrite-replay.patch");
        assert.match(patch.retirement.requires, /terminal unknown-outcome classification/);
        assert.match(patch.retirement.requires, /real post-write EOF/);
        assert.match(patch.retirement.requires, /empty accepted model-pool stream/);
        assert.match(patch.retirement.requires, /incomplete SSE frames/);
        assert.match(patch.retirement.requires, /internal POST replay/);
        assert.match(
          patch.retirement.requires,
          /generation-only submission tracking with replayable token counting/,
        );
        assert.match(
          patch.retirement.requires,
          /exactly one request-scoped failed stream result for local and Home observers/,
        );
        assert.match(patch.retirement.requires, /JSON document error envelopes/);
        assert.match(patch.retirement.requires, /terminal Antigravity credits fallback/);
        assert.match(
          patch.retirement.requires,
          /buffered Claude incomplete-response classification/,
        );
        assert.match(
          patch.retirement.requires,
          /direct Fast credential-rate-limit result recording and cooldown/,
        );
        assert.match(patch.retirement.requires, /explicit HTTP and SSE refusal regressions/);
        assert.match(
          patch.retirement.requires,
          /no replay across models, credentials and retry rounds/,
        );
        assert.match(
          patch.retirement.requires,
          /public 502 upstream_outcome_unknown with retryable false/,
        );
        assert.match(
          patch.retirement.requires,
          /existing proxy and protocol selection, and release updates/,
        );
      } else if (patch.identity === "cliproxy-home-oauth-dispatch-expiry") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0600-home-oauth-dispatch-expiry.patch");
        assert.match(patch.retirement.requires, /five-minute dispatch safety window/);
        assert.match(
          patch.retirement.requires,
          /scheduler, full-credential and affinity admission/,
        );
        assert.match(patch.retirement.requires, /no stale upstream dispatch/);
        assert.match(
          patch.retirement.requires,
          /next-account fallback, clean temporary unavailability/,
        );
        assert.match(patch.retirement.requires, /same-UUID fresh replacement/);
        assert.match(
          patch.retirement.requires,
          /quota-deadline compatibility through native public requests/,
        );
      } else if (patch.identity === "cliproxy-node-home-funding-test-fixtures") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0604-node-home-funding-test-fixtures.patch");
        assert.match(patch.retirement.requires, /approved ValidateUsageCreditTurn methods/);
        assert.match(patch.retirement.requires, /five retained-account Home dispatcher fixtures/);
        assert.match(patch.retirement.requires, /no product Go changes/);
        assert.match(patch.retirement.requires, /without dropping existing selections/);
        assert.match(patch.retirement.requires, /funding-denial and missing-validator controls/);
      } else if (patch.identity === "cliproxy-node-generation-submission") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0650-node-generation-submission.patch");
        assert.match(patch.retirement.requires, /guards only generation sends/);
        assert.match(
          patch.retirement.requires,
          /ambiguous WebSocket frame writes as terminal unknown/,
        );
        assert.match(patch.retirement.requires, /positively validates provider refusal payloads/);
        assert.match(
          patch.retirement.requires,
          /Generic credential, refresh and auxiliary HTTP calls remain untracked/,
        );
      } else if (patch.identity === "cliproxy-home-oauth-session-proxy") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0758-home-oauth-session-proxy.patch");
        assert.match(patch.retirement.requires, /optional proxy_url on \/oauth\/auth-url/);
        assert.match(patch.retirement.requires, /never through Home's own proxy or direct/);
        assert.match(
          patch.retirement.requires,
          /through-the-proxy, unreachable, absent, invalid, device-flow and plugin regressions/,
        );
      } else if (patch.identity === "cliproxy-home-safe-stop") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0695-home-safe-stop.patch");
        assert.match(patch.retirement.requires, /never cancels a claimed provider refresh call/);
        assert.match(patch.retirement.requires, /refresh_in_flight on its database-free \/healthz/);
        assert.match(
          patch.retirement.requires,
          /cancelled-caller, drain, refused-while-draining and rejection-line regressions/,
        );
      } else if (patch.identity === "cliproxy-home-scheduler-fail-closed") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0694-home-scheduler-fail-closed.patch");
        assert.match(patch.retirement.requires, /scheduler-required/);
        assert.match(patch.retirement.requires, /never falling back to the built-in selector/);
        assert.match(
          patch.retirement.requires,
          /fused, fused-during-pick, never-loaded and unchanged-veto regressions/,
        );
      } else if (patch.identity === "cliproxy-home-coordination-pool") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0691-home-coordination-pool.patch");
        assert.match(patch.retirement.requires, /pgsql\.coordination-max-open-conns/);
        assert.match(patch.retirement.requires, /while the main pool is saturated/);
        assert.match(
          patch.retirement.requires,
          /saturated-main-pool heartbeat, node-lookup and node-listing regressions/,
        );
        assert.match(patch.retirement.requires, /management node listing/);
      } else if (patch.identity === "cliproxy-home-live-owner-members") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0732-home-live-owner-members.patch");
        assert.match(
          patch.retirement.requires,
          /only after the Home that holds it has stopped heartbeating/,
        );
        assert.match(
          patch.retirement.requires,
          /live-owner, silent-owner, expired-owner, backstop and own-node regressions/,
        );
      } else if (patch.identity === "cliproxy-home-cooldown-provider-time") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0763-home-cooldown-provider-time.patch");
        assert.match(patch.retirement.requires, /never later on the blind backoff/);
        assert.match(patch.retirement.requires, /never shortens an open window/);
        assert.match(
          patch.retirement.requires,
          /provider-time, high-backoff, floor, open-window and usage-payload regressions/,
        );
      } else if (patch.identity === "cliproxy-home-limit-reading") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0770-home-limit-reading.patch");
        assert.match(patch.retirement.requires, /without making the report wait/);
        assert.match(
          patch.retirement.requires,
          /limit-reading, non-blocking-report, own-window, accepted-reading and per-model regressions/,
        );
      } else if (patch.identity === "cliproxy-home-usage-queue-stop-drain") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0842-home-usage-queue-stop-drain.patch");
        assert.match(patch.retirement.requires, /drains Home's usage queue before Home retires/);
        assert.match(patch.retirement.requires, /a usage row is never written twice/);
        assert.match(
          patch.retirement.requires,
          /stop-drain, database-away, wait-ended, after-stop, bound and gauge regressions/,
        );
      } else if (patch.identity === "cliproxy-home-app-log-once-a-second") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0840-home-app-log-once-a-second.patch");
        assert.match(patch.retirement.requires, /writes them once a second as multi-row INSERTs/);
        assert.match(patch.retirement.requires, /only the diagnostic database row waits/);
        assert.match(
          patch.retirement.requires,
          /one-batch, never-waits, bound, failed-flush, final-flush and push-path regressions/,
        );
      } else if (patch.identity === "cliproxy-node-limit-failover") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0769-node-limit-failover.patch");
        assert.match(patch.retirement.requires, /within 48 frames, 1 MiB and 5 s/);
        assert.match(patch.retirement.requires, /one more pick within one cancel bound/);
        assert.match(
          patch.retirement.requires,
          /bootstrap-hold, realistic-limit, time-bound, byte-identity, off-switch, excluded-release, websocket-release, extra-pick and 25-call burst regressions/,
        );
      } else if (patch.identity === "cliproxy-node-limit-failover-usage-pair-test") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0771-node-limit-failover-usage-pair-test.patch");
        assert.match(patch.retirement.requires, /changes only a test/);
        assert.match(patch.retirement.requires, /under the call's one request_id/);
      } else if (patch.identity === "cliproxy-node-nonstream-unknown-outcome") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0790-node-nonstream-unknown-outcome.patch");
        assert.match(patch.retirement.requires, /whatever scope the failure behind it has/);
        assert.match(
          patch.retirement.requires,
          /non-streamed credential-scoped unknown-outcome regression/,
        );
      } else if (patch.identity === "cliproxy-node-plugin-response-hooks-fast") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0831-node-plugin-response-hooks-fast.patch");
        assert.match(patch.retirement.requires, /reads the live snapshot on every call/);
        assert.match(
          patch.retirement.requires,
          /one-copy-per-chunk and plugin-loaded-later regressions/,
        );
      } else if (patch.identity === "cliproxy-node-subscription-lapse-settle") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0828-node-subscription-lapse-settle.patch");
        assert.match(patch.retirement.requires, /the switch only retargets the next lifetime/);
        assert.match(
          patch.retirement.requires,
          /subscription-lapse, heartbeat-switch and timing-branch regressions/,
        );
      } else if (patch.identity === "cliproxy-node-dispatch-reply-wait") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0827-node-dispatch-reply-wait.patch");
        assert.match(patch.retirement.requires, /past the caller's own deadline/);
        assert.match(patch.retirement.requires, /settles a rebalance for as long/);
        assert.match(
          patch.retirement.requires,
          /silent-past-the-bound and rebalance-settle regressions/,
        );
      } else if (patch.identity === "cliproxy-node-tunnel-initial-list-test") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0768-node-tunnel-initial-list-test.patch");
        assert.match(patch.retirement.requires, /changes only tests/);
        assert.match(
          patch.retirement.requires,
          /either the initial list or the next server_online/,
        );
      } else if (patch.identity === "cliproxy-node-websocket-idle-eof-test") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0766-node-websocket-idle-eof-test.patch");
        assert.match(patch.retirement.requires, /changes only a test/);
        assert.match(
          patch.retirement.requires,
          /accepts either refusal, or waits until the node has seen the EOF/,
        );
      } else if (patch.identity === "cliproxy-node-websocket-terminal-frame") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0765-node-websocket-terminal-frame.patch");
        assert.match(patch.retirement.requires, /still cut off a blocked one/);
        assert.match(patch.retirement.requires, /never closes the socket under a terminal frame/);
        assert.match(
          patch.retirement.requires,
          /finishing-writer, replay-close, teardown and blocked-writer regressions/,
        );
      } else if (patch.identity === "cliproxy-node-provider-retry-time") {
        assert.equal(name, "node");
        assert.equal(patch.file, "0764-node-provider-retry-time.patch");
        assert.match(
          patch.retirement.requires,
          /assumes carry 0646's metadata-only failure keeps only the status/,
        );
        assert.match(patch.retirement.requires, /without any provider body or header/);
        assert.match(
          patch.retirement.requires,
          /Claude, Codex and Antigravity on-the-wire regression/,
        );
      } else if (patch.identity === "cliproxy-home-funding-aged-reading") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0762-home-funding-aged-reading.patch");
        assert.match(patch.retirement.requires, /aged out from being refused outright/);
        assert.match(patch.retirement.requires, /decides on the fresh reading before it refuses/);
        assert.match(
          patch.retirement.requires,
          /aged-reading, bounded-refresh and wait-for-in-flight-probe regressions/,
        );
      } else if (patch.identity === "cliproxy-home-node-liveness-floor") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0736-home-node-liveness-floor.patch");
        assert.match(
          patch.retirement.requires,
          /node liveness timeout of at least its configured floor/,
        );
        assert.match(
          patch.retirement.requires,
          /stored-floor, short-stall, past-the-floor and lifecycle-rule regressions/,
        );
      } else if (patch.identity === "cliproxy-home-database-distance") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0741-home-database-distance.patch");
        assert.match(
          patch.retirement.requires,
          /shortest database round trip over its coordination pool/,
        );
        assert.match(
          patch.retirement.requires,
          /measured-distance and unavailable-database regressions/,
        );
      } else if (patch.identity === "cliproxy-home-heartbeat-fresh-lease") {
        assert.equal(name, "home");
        assert.equal(patch.file, "0735-home-heartbeat-fresh-lease.patch");
        assert.match(patch.retirement.requires, /without the election gate's row lock/);
        assert.match(
          patch.retirement.requires,
          /keeps the master flag no longer than the lease it read/,
        );
        assert.match(
          patch.retirement.requires,
          /follower-never-waits, steady-lease, lease-expiry, blocked-renewal and stalled-master election regressions/,
        );
      } else {
        assert.ok(
          patch.retirement.requires.includes("forced failure") &&
            patch.retirement.requires.includes("purge"),
        );
      }
      files.push(patch.file);
    }
  }
  assert.equal(new Set(files).size, files.length);
  assert.deepEqual(
    files.sort(),
    readdirSync(new URL("containers/pool/patches/", root))
      .filter((file) => file.endsWith(".patch"))
      .sort(),
  );
});
