// Run only through the parent's managed proof slot. This starts the full Cloud harness;
// it never substitutes an HTML page, an API response, or a fabricated change event.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { Effect, Redacted } from "effect";
import { root, runtime, until } from "./recipes/harness.mjs";
import { poolCloudHarness } from "./recipes/pool-cloud-harness.mjs";
import { changeFeedRecoveryProof } from "./recipes/change-feed-recovery-proof.mjs";
import { startScopedChangeFixture } from "./recipes/scoped-change-fixture.mjs";
import { accountTrafficProof } from "./recipes/account-traffic-proof.mjs";
import { accountTrafficPrivacyProof } from "./recipes/account-traffic-privacy-proof.mjs";
import { holdInitialAccountsProjection } from "./recipes/initial-accounts-projection.mjs";
import { cloudLocks } from "../.upstream/e2e/support/cloud-locks.ts";
import { Target } from "../.upstream/e2e/support/platform.ts";
import { roleHost } from "../.upstream/e2e/support/role-hosts.ts";
import {
  batchedReads,
  batchPath,
  splitRoutedReads,
} from "../.upstream/e2e/support/read-batches.ts";
import { redactLogText } from "../src/feedback/logs.ts";
import { requestShape } from "./recipes/request-shape.mjs";

const { chromium } = createRequire(join(root, ".upstream/package.json"))("playwright");
const args = process.argv.slice(2);
const accountsOnly = args.includes("--accounts-only");
const trafficOnly = args.includes("--traffic-only");
const directory = resolve(
  args.find((arg) => !arg.startsWith("--")) ??
    join(root, ".generated/scoped-change-consumers", randomBytes(6).toString("hex")),
);
await mkdir(directory, { recursive: true, mode: 0o700 });
process.chdir(join(root, ".upstream"));
const checks = [],
  screenshots = [];
const diagnostics = { pool: { proved: false } };
/** The current page's open reads; set once a page is watched. */
let openReads = () => [];
const check = (name, actual, expected) => {
  assert.deepEqual(actual, expected, name);
  checks.push(name);
};
const browserWork = (work) => Effect.promise(work).pipe(Effect.timeout("30 seconds"));
const resources = (url) => /^\/api\/organizations\/[^/]+\/resources\/accounts$/.test(url.pathname);
const accountReads = (request) => {
  const path = new URL(request.url()).pathname;
  if (request.method() === "GET" && resources(new URL(request.url()))) return 1;
  if (request.method() === "POST" && path === batchPath)
    return batchedReads(request.postData()).filter(
      (read) => read.group === "resourceAccess" && read.endpoint === "accounts",
    ).length;
  return 0;
};

const program = Effect.gen(function* () {
  const h = yield* poolCloudHarness(directory, {
    resets: true,
    fixtureFactory: startScopedChangeFixture,
  });
  const browserOrigin = roleHost(h.origin, "app");
  diagnostics.runtimeDirectory = h.runtimeDirectory;
  diagnostics.fixtureFailures = h.fixture.scoped.failures;
  const identity = yield* h.request("GET", "/api/auth/get-session");
  const pool = yield* until(
    h.request("GET", `${h.prefix}/apps`),
    (apps) => apps.some((app) => app.name === `${identity.user.name}'s pool`),
    "native pool provisioning did not finish",
  ).pipe(Effect.map((apps) => apps.find((app) => app.name === `${identity.user.name}'s pool`)));
  yield* until(
    h.request("GET", `${h.appPath(pool.id)}/accounts/app`),
    (links) => links.some((link) => link.requirement === "pool" && link.hostManaged),
    "native pool access was not linked",
  );
  const provider = yield* h.request("POST", `${h.prefix}/apps/install`, {
    entry: "provider-openai",
    name: "Synthetic scoped-change provider",
  });
  h.fixture.prepareAcquisition(null, "synthetic-scoped-change-codex", "codex", 2);
  const pending = yield* h.request(
    "POST",
    `${h.appPath(provider.id)}/accounts/app/openai/connections`,
    {
      destination: { kind: "shared", audience: { kind: "everyone" } },
    },
  );
  const connection = `${h.prefix}/connections/${pending.id}/interactive`;
  yield* h.request("POST", `${connection}/start`, { method: "codex" });
  const saved = yield* h.request("GET", `${connection}/status`);
  check("account saved through the actual hosted provider connection", saved.state, "connected");
  yield* h.request("PUT", `${h.appPath(pool.id)}/accounts/app/openai/${saved.account.id}`);
  const account = `${h.prefix}/accounts/${saved.account.id}`;
  let label = "Synthetic scoped account";
  yield* h.request("PATCH", account, { label });
  yield* h.request("POST", `${account}/observations/refresh`);
  yield* until(
    h.request("GET", `${h.prefix}/resources/accounts`),
    (rows) => rows.some((row) => row.id === saved.account.id),
    "saved account projection unavailable",
  );

  // cloudLocks' supported fixture uses only Target.directory to reach this managed database.
  const database = yield* cloudLocks.pipe(
    Effect.provideService(Target, { directory: h.runtimeDirectory }),
  );
  const scope = `organization:${h.actors.organization.id}`;
  const head = () =>
    database
      .run({
        sql: "select revision::text from hosted_change_heads where scope=$1 and topic='accounts' and resource='*'",
        params: [scope],
      })
      .pipe(Effect.map((rows) => rows[0]?.revision ?? "0"));
  const outboxEmpty = () =>
    database.run({
      sql: `select count(p.*)::text as count, max(p.revision)::text as revision,
        max(p.updated_at)::text as updated_at,
        (select revision::text from hosted_change_heads where scope=$1 and topic='accounts' and resource='*') as head
        from hosted_change_pending p where scope=$1 and topic='accounts' and resource='*'`,
      params: [scope],
    });
  const maintenanceTick = () =>
    Effect.promise(async () => {
      const response = await fetch(
        `${h.origin}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent("* * * * *")}`,
      );
      assert.equal(response.status, 200, "the controlled maintenance tick succeeds");
      await response.text();
    }).pipe(Effect.timeout("60 seconds"));
  // A pass can precede a provisioning tail. Each bounded retry drives the public delivery path.
  const barrier = () => {
    const progress = { attempts: 0, last: undefined };
    diagnostics.changeBarrier = progress;
    return until(
      Effect.gen(function* () {
        progress.attempts++;
        yield* h.request("PATCH", account, { label });
        const rows = yield* outboxEmpty();
        progress.last = rows[0];
        return rows;
      }),
      (rows) => rows[0]?.count === "0",
      "change outbox did not drain",
    ).pipe(
      Effect.timeoutOrElse({
        duration: "15 seconds",
        orElse: () => Effect.fail("change outbox did not drain"),
      }),
    );
  };
  // A visible owner pool can precede the other member's initial account and app commits.
  // Scheduled Basalt maintenance is unrelated to this one-time fixture setup milestone.
  yield* until(
    Effect.gen(function* () {
      const rows = yield* database.run({
        sql: `select kind, status from hosted_provisioning
          where organization_id=$1 and kind in ('team', 'member') and id not like 'basalt-%'`,
        params: [h.actors.organization.id],
      });
      diagnostics.initialProvisioning = rows;
      return rows;
    }),
    (rows) =>
      rows.some((row) => row.kind === "team") && rows.every((row) => row.status === "succeeded"),
    "initial organization provisioning did not finish before measuring reads",
  );
  const beforeMaintenance = yield* h.request("GET", `${h.prefix}/changes/current?pool=${pool.id}`);
  // Initial provisioning does not include the first tick's account checks and rollout jobs.
  yield* maintenanceTick();
  yield* barrier();
  const afterMaintenance = yield* h.request("GET", `${h.prefix}/changes/current?pool=${pool.id}`);
  diagnostics.initialMaintenance = {
    before: beforeMaintenance.revisions,
    after: afterMaintenance.revisions,
  };
  const browser = yield* Effect.acquireRelease(
    Effect.promise(() => chromium.launch({ headless: true })),
    (browser) => Effect.promise(() => browser.close()),
  );

  yield* browserWork(() => h.fixture.scoped.initialize(pool.id, identity.user.id));
  yield* browserWork(() => h.fixture.scoped.commitRequest("synthetic-account-baseline"));
  if (trafficOnly) {
    yield* accountTrafficProof({
      h,
      database,
      browser,
      pool,
      saved,
      check,
      diagnostics,
      directory,
    });
    yield* accountTrafficPrivacyProof({ h, database, browser, check, diagnostics, directory });
    return {
      complete: true,
      accountsProved: true,
      poolProved: false,
      checks,
      screenshots,
      syntheticOnly: true,
      diagnostics,
    };
  }
  const seriesReads = () =>
    h.fixture.scoped.reads.filter((read) => read.kind === "poolUsageSeries").length;
  const successReads = () =>
    h.fixture.scoped.reads.filter((read) => read.kind === "lastSuccessAt").length;

  for (const width of [1280, 390]) {
    const context = yield* Effect.acquireRelease(
      Effect.promise(() =>
        browser.newContext({ viewport: { width, height: 900 }, ignoreHTTPSErrors: true }),
      ),
      (context) => Effect.promise(() => context.close()),
    );
    const cookies = Redacted.value(yield* h.actors.owner.cookies);
    yield* browserWork(() => context.addCookies([...cookies]));
    yield* browserWork(() =>
      context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        const local =
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
          url.hostname.endsWith(".localhost");
        return !["http:", "https:"].includes(url.protocol) || local
          ? route.fallback()
          : route.abort("blockedbyclient");
      }),
    );
    const initialProjection =
      width === 1280
        ? yield* browserWork(() =>
            holdInitialAccountsProjection(context, () => splitRoutedReads(context, browserOrigin)),
          )
        : undefined;
    if (initialProjection === undefined)
      yield* browserWork(() => splitRoutedReads(context, browserOrigin));
    const page = yield* browserWork(() => context.newPage());
    if (initialProjection) yield* Effect.addFinalizer(() => Effect.sync(initialProjection.release));
    let reads = 0,
      routingReads = 0;
    diagnostics.accountProgress = { width, phase: "initial", responses: [], heads: [] };
    const progress = diagnostics.accountProgress;
    // Each read the proof waits on, with when it started, so a wait that times out can say which.
    const inFlight = new Map(),
      idleWaiters = new Set();
    openReads = () =>
      [...inFlight].map(([request, started]) =>
        requestShape(request.method(), request.url(), Date.now() - started),
      );
    const finished = (request) => {
      inFlight.delete(request);
      if (!inFlight.size) {
        for (const resolve of idleWaiters) resolve();
        idleWaiters.clear();
      }
    };
    const resourceIdle = () =>
      inFlight.size === 0 ? Promise.resolve() : new Promise((resolve) => idleWaiters.add(resolve));
    page.on("request", (request) => {
      const count = accountReads(request);
      reads += count;
      const routing =
        request.method() === "GET" &&
        new URL(request.url()).pathname.endsWith("/pool-credit-policy");
      if (routing) routingReads++;
      if (
        routing ||
        count ||
        /\/pool-usage\/(?:series|last-success)$/.test(new URL(request.url()).pathname)
      )
        inFlight.set(request, Date.now());
    });
    page.on("requestfinished", finished);
    page.on("requestfailed", (request) => {
      if (accountReads(request))
        (progress.failed ??= []).push({
          error: request.failure()?.errorText ?? "unknown",
          path: new URL(request.url()).pathname,
        });
      finished(request);
    });
    page.on("pageerror", (error) => {
      (diagnostics.pageErrors ??= []).push(redactLogText(String(error)));
    });
    const currentReads = [];
    const lastSuccessResponses = [];
    let initialAccountsResponse;
    page.on("response", (response) => {
      const pathname = new URL(response.url()).pathname;
      if (pathname.endsWith("/pool-usage/last-success") && response.status() === 200)
        lastSuccessResponses.push(response);
      if (pathname.endsWith("/changes/current")) {
        currentReads.push(response);
        void response
          .json()
          .then((body) =>
            progress.heads.push({
              status: response.status(),
              revisions: body.revisions?.map(({ topic, revision }) => ({ topic, revision })),
            }),
          )
          .catch(() => undefined);
      }
      if (resources(new URL(response.url()))) {
        if (response.request().method() === "GET" && response.status() === 200)
          initialAccountsResponse ??= response;
        const entry = { status: response.status(), labels: [] };
        progress.responses.push(entry);
        void response
          .json()
          .then((body) => {
            entry.labels = Array.isArray(body) ? body.map(({ label }) => label) : [];
          })
          .catch(() => undefined);
      }
    });
    let gate;
    const activeHolds = new Set();
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        gate?.release();
        await Promise.allSettled(activeHolds);
      }),
    );
    yield* browserWork(() =>
      page.route(resources, (route) => {
        if (gate === undefined || gate.claimed) return route.fallback();
        gate.claimed = true;
        const held = gate;
        const work = (async () => {
          // Hold the original request so authentication stays on the browser's normal path.
          held.enter();
          await held.released;
          await route.fallback();
        })();
        activeHolds.add(work);
        return work.finally(() => activeHolds.delete(work));
      }),
    );
    const row = (name) => page.getByRole("button", { name: `Manage ${name}`, exact: true }).first();
    const updating = () =>
      page
        .getByRole("status")
        .filter({ hasText: /updating/i })
        .first();
    const flush = () =>
      Promise.all([
        page.evaluate(
          () =>
            new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        ),
        page.clock.runFor(80),
      ]);
    const shot = async (phase) => {
      const name = `accounts-${width}-${phase}.png`;
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        `Accounts at ${width}: no horizontal overflow`,
      );
      await page.screenshot({ path: join(directory, name), fullPage: true });
      screenshots.push(name);
    };
    yield* browserWork(() => page.clock.install());
    yield* browserWork(() =>
      page.goto(`${browserOrigin}/org/${h.actors.organization.slug}/accounts`),
    );
    yield* browserWork(() => row(label).waitFor());
    yield* browserWork(() =>
      currentReads.some((response) => response.status() === 200)
        ? Promise.resolve()
        : page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname.endsWith("/changes/current") &&
              response.status() === 200,
          ),
    );
    const joinInitialProjection = async () => {
      const response =
        initialAccountsResponse ??
        (await page.waitForResponse(
          (response) =>
            response.request().method() === "GET" &&
            resources(new URL(response.url())) &&
            response.status() === 200,
        ));
      await response.finished();
    };
    yield* browserWork(() =>
      initialProjection
        ? initialProjection.verifyJoin(page, joinInitialProjection, row(label), updating())
        : joinInitialProjection(),
    );
    yield* browserWork(async () => {
      await resourceIdle();
      await updating().waitFor({ state: "hidden" });
      await flush();
      await resourceIdle();
      await shot("before");
    });
    const idle = reads;
    yield* browserWork(() => page.clock.runFor(6_100).then(flush));
    check(
      `Accounts at ${width}: unchanged virtual time over five seconds makes no resource read`,
      reads - idle,
      0,
    );
    initialProjection?.assertJoined();

    let enter, release;
    const started = new Promise((resolve) => {
      enter = resolve;
    });
    const released = new Promise((resolve) => {
      release = resolve;
    });
    gate = { enter, release, released, claimed: false };
    const beforeHead = yield* head();
    const beforeReads = reads;
    const nextLabel = `Synthetic scoped account ${width}`;
    yield* h.request("PATCH", account, { label: nextLabel });
    yield* browserWork(() => started);
    const afterHead = yield* head();
    assert.ok(
      BigInt(afterHead) > BigInt(beforeHead),
      "the actual label PATCH advances the SQL trigger's revision",
    );
    checks.push(`Accounts at ${width}: real host write advanced SQL journal`);
    yield* browserWork(async () => {
      await row(label).waitFor();
      await updating().waitFor();
      check(
        `Accounts at ${width}: held update retains the original row`,
        await row(label).isVisible(),
        true,
      );
      check(
        `Accounts at ${width}: unaccepted label is not published`,
        await row(nextLabel).count(),
        0,
      );
      await shot("updating");
      progress.phase = "release-held-browser-request";
      const answered = page.waitForResponse(
        (response) => response.request().method() === "GET" && resources(new URL(response.url())),
      );
      gate.release();
      assert.equal((await answered).status(), 200, "the released browser read is authenticated");
      progress.phase = "await-new-label";
    });
    yield* browserWork(async () => {
      await row(nextLabel).waitFor();
      progress.phase = "await-updating-hidden";
      await updating().waitFor({ state: "hidden" });
      await resourceIdle();
      await flush();
      await shot("after");
    });
    gate = undefined;
    label = nextLabel;
    check(
      `Accounts at ${width}: one committed write makes exactly one resources/accounts read`,
      reads - beforeReads,
      1,
    );

    const quietReads = reads;
    yield* h.request("PATCH", account, { label });
    yield* barrier();
    check(`Accounts at ${width}: no-op PATCH leaves SQL head unchanged`, yield* head(), afterHead);
    yield* browserWork(() => page.clock.runFor(6_100).then(flush));
    check(
      `Accounts at ${width}: no-op PATCH makes no resources/accounts read`,
      reads - quietReads,
      0,
    );
    // Replay the producer's actual committed revision through its real outbox, never a made-up hint.
    yield* database.run({
      sql: `insert into hosted_change_pending(scope,topic,resource,revision)
        select scope,topic,resource,revision from hosted_change_heads
        where scope=$1 and topic='accounts' and resource='*'
        on conflict(scope,topic,resource) do update set revision=excluded.revision,updated_at=now()`,
      params: [scope],
    });
    yield* barrier();
    yield* browserWork(() => page.clock.runFor(6_100).then(flush));
    check(
      `Accounts at ${width}: duplicate committed revision makes no resources/accounts read`,
      reads - quietReads,
      0,
    );
    check(
      `Accounts at ${width}: duplicate delivery leaves SQL head unchanged`,
      yield* head(),
      afterHead,
    );
    // The actual pool journal feeds the host's usage cells, independently of account observations.
    progress.phase = "await-initial-host-usage";
    yield* until(
      Effect.sync(seriesReads),
      (count) => count > 0,
      "the Accounts page did not read pool usage",
    );
    yield* browserWork(resourceIdle);
    yield* browserWork(async () => {
      const response =
        lastSuccessResponses[0] ??
        (await page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname.endsWith("/pool-usage/last-success") &&
            response.status() === 200,
        ));
      await response.finished();
    });
    const usageBefore = { series: seriesReads(), success: successReads() };
    assert.ok(usageBefore.series >= 2, "the real Accounts page loaded both pool usage ranges");
    assert.ok(usageBefore.success > 0, "the mapped Accounts page read last-success");
    diagnostics.hostUsage = { initial: usageBefore };
    progress.phase = "host-usage-idle";
    yield* browserWork(() => page.clock.runFor(31_000).then(flush));
    check(
      `Accounts at ${width}: idle time beyond the former poll interval makes no usage read`,
      { series: seriesReads(), success: successReads() },
      usageBefore,
    );
    progress.phase = "host-usage-observation";
    const observedBefore = yield* database.run({
      sql: "select revision::text from hosted_change_heads where scope=$1 and topic='observations' and resource='*'",
      params: [scope],
    });
    h.fixture.refreshReading("synthetic-scoped-change-codex");
    // Make this synthetic report eligible; the real HTTP writer still owns the revision.
    yield* database.run({
      sql: "update executor_account_observations set next_allowed_at=to_timestamp(0) where account=$1",
      params: [saved.account.id],
    });
    yield* h.request("POST", `${account}/observations/refresh`);
    yield* until(
      database.run({
        sql: "select revision::text from hosted_change_heads where scope=$1 and topic='observations' and resource='*'",
        params: [scope],
      }),
      (rows) => BigInt(rows[0]?.revision ?? "0") > BigInt(observedBefore[0]?.revision ?? "0"),
      "the real observation refresh did not commit its revision",
    );
    yield* browserWork(() => page.clock.runFor(200).then(flush));
    check(
      `Accounts at ${width}: an unrelated observation revision makes no usage read`,
      { series: seriesReads(), success: successReads() },
      usageBefore,
    );
    progress.phase = "host-usage-commit";
    const usageAnswered = page
      .waitForResponse(
        (response) =>
          new URL(response.url()).pathname.endsWith("/pool-usage/series") &&
          response.status() === 200,
      )
      .then((response) => response.finished());
    const successAnswered = page
      .waitForResponse(
        (response) =>
          new URL(response.url()).pathname.endsWith("/pool-usage/last-success") &&
          response.status() === 200,
      )
      .then((response) => response.finished());
    yield* browserWork(() => h.fixture.scoped.commitRequest(`synthetic-account-${width}`));
    yield* browserWork(() => Promise.all([usageAnswered, successAnswered]));
    yield* browserWork(() => page.clock.runFor(200).then(flush));
    check(
      `Accounts at ${width}: a relevant usage revision refreshes mapped last-success once`,
      successReads() - usageBefore.success,
      1,
    );
    assert.ok(
      seriesReads() > usageBefore.series && seriesReads() - usageBefore.series <= 3,
      "one usage revision refreshes each of the two traffic ranges and optional token window at most once",
    );
    yield* browserWork(resourceIdle);
    const acceptedUsage = { series: seriesReads(), success: successReads() };
    diagnostics.hostUsage = { initial: usageBefore, relevant: acceptedUsage };
    progress.phase = "host-usage-duplicate";
    yield* browserWork(() => h.fixture.scoped.duplicate());
    yield* browserWork(() => page.clock.runFor(200).then(flush));
    check(
      `Accounts at ${width}: duplicate usage delivery makes no usage read`,
      { series: seriesReads(), success: successReads() },
      acceptedUsage,
    );
    progress.phase = "pool-account-routing";
    yield* browserWork(async () => {
      await page.goto(
        `${browserOrigin}/org/${h.actors.organization.slug}/apps/${pool.id}?view=app`,
      );
      await page
        .frameLocator('[data-app-frames] iframe:not([src*="/history"])')
        .getByRole("heading", { name: "How much are we using?", exact: true })
        .waitFor();
    });

    yield* browserWork(() =>
      page.route(
        (url) => url.pathname.endsWith("/pool-credit-policy"),
        (route) => route.fallback(),
      ),
    );
    const routingAnswered = () =>
      page
        .waitForResponse((response) =>
          new URL(response.url()).pathname.endsWith("/pool-credit-policy"),
        )
        .then(async (response) => {
          await response.finished();
          assert.equal(response.status(), 200, "the actual host routing read succeeds");
        });
    yield* browserWork(async () => {
      const answered = routingAnswered();
      await page.goto(
        `${browserOrigin}/org/${h.actors.organization.slug}/apps/${pool.id}?view=accounts`,
      );
      await answered;
      await page.getByText("Account selection", { exact: true }).waitFor();
      await updating().waitFor({ state: "hidden" });
      await resourceIdle();
      await flush();
    });
    assert.ok(routingReads > 0, "the pool Accounts page read its routing policy");
    const routingBefore = routingReads;
    diagnostics.hostRouting = { initial: routingBefore, initialHeads: progress.heads.slice(-2) };
    yield* browserWork(() => page.clock.runFor(31_000).then(flush));
    diagnostics.hostRouting.idle = routingReads;
    diagnostics.hostRouting.idleHeads = progress.heads.slice(-2);
    check(
      `Pool Accounts at ${width}: idle time makes no routing read`,
      routingReads,
      routingBefore,
    );
    yield* browserWork(() =>
      h.fixture.scoped.commitRequest(`synthetic-routing-unrelated-${width}`),
    );
    yield* browserWork(() => page.clock.runFor(200).then(flush));
    check(
      `Pool Accounts at ${width}: unrelated usage revision makes no routing read`,
      routingReads,
      routingBefore,
    );
    yield* browserWork(async () => {
      const answered = routingAnswered();
      await h.fixture.scoped.commitReading();
      await answered;
      await resourceIdle();
      await flush();
    });
    check(
      `Pool Accounts at ${width}: relevant reading revision refreshes routing once`,
      routingReads - routingBefore,
      1,
    );
    if (width === 390) {
      const before = yield* h.request("GET", `${h.prefix}/changes/current?pool=${pool.id}`);
      yield* maintenanceTick();
      const after = yield* h.request("GET", `${h.prefix}/changes/current?pool=${pool.id}`);
      diagnostics.hostRouting.controlledTick = {
        before: before.revisions,
        after: after.revisions,
      };
    }
    const duplicateHeads = yield* h.request("GET", `${h.prefix}/changes/current?pool=${pool.id}`);
    yield* browserWork(() => h.fixture.scoped.duplicate());
    yield* browserWork(() => page.clock.runFor(200).then(flush));
    const afterDuplicate = yield* h.request("GET", `${h.prefix}/changes/current?pool=${pool.id}`);
    diagnostics.hostRouting.duplicateHeads = {
      before: duplicateHeads.revisions,
      after: afterDuplicate.revisions,
    };
    check(
      `Pool Accounts at ${width}: duplicate delivery leaves the measured heads unchanged`,
      afterDuplicate.revisions,
      duplicateHeads.revisions,
    );
    check(
      `Pool Accounts at ${width}: duplicate reading revision makes no routing read`,
      routingReads - routingBefore,
      1,
    );
    if (width === 390)
      check(
        "Pool Accounts at 390: settled maintenance tick leaves measured heads unchanged",
        diagnostics.hostRouting.controlledTick.after,
        diagnostics.hostRouting.controlledTick.before,
      );
    diagnostics.hostRouting.relevant = routingReads;
    yield* browserWork(() => shot("routing-after"));
    yield* browserWork(() => page.goto("about:blank"));
  }
  diagnostics.accounts = { proved: true, widths: [1280, 390] };
  yield* changeFeedRecoveryProof({
    h,
    browser,
    database,
    label,
    check,
    diagnostics,
    directory,
    accountReads,
  });
  if (!accountsOnly) {
    let model = "synthetic-model-before";
    const baseline = yield* browserWork(() => h.fixture.scoped.commitRequest(model));
    let requestCount = baseline.count;
    assert.notEqual(baseline.hash, pool.id, "the SQL history hash differs from the actual AppId");
    check("native provisioned pool has an actual AppId", pool.id.startsWith("app_"), true);
    for (const width of [1280, 390]) {
      const context = yield* Effect.acquireRelease(
        Effect.promise(() =>
          browser.newContext({ viewport: { width, height: 900 }, ignoreHTTPSErrors: true }),
        ),
        (context) => Effect.promise(() => context.close()),
      );
      const cookies = Redacted.value(yield* h.actors.owner.cookies);
      yield* browserWork(() => context.addCookies([...cookies]));
      yield* browserWork(() =>
        context.route("**/*", (route) => {
          const url = new URL(route.request().url());
          const local =
            ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
            url.hostname.endsWith(".localhost");
          return !["http:", "https:"].includes(url.protocol) || local
            ? route.fallback()
            : route.abort("blockedbyclient");
        }),
      );
      const page = yield* browserWork(() => context.newPage());
      page.on("pageerror", (error) => {
        (diagnostics.pageErrors ??= []).push(redactLogText(String(error)));
      });
      yield* browserWork(() => page.clock.install());
      let frame = page.frameLocator('[data-app-frames] iframe:not([src*="/history"])');
      const requestRow = (name) =>
        frame.getByRole("button", { name: new RegExp(`Show metadata for ${name} at`) }).first();
      const historyReads = () =>
        h.fixture.scoped.reads.filter((read) => read.kind === "history").length;
      const overviewReads = () =>
        h.fixture.scoped.reads.filter((read) => read.kind === "poolUsageSummary").length;
      const updating = () =>
        frame
          .getByRole("status")
          .filter({ hasText: /updating/i })
          .first();
      const requestTotal = (count) =>
        frame
          .getByRole("region", { name: "Requests", exact: true })
          .getByText(count.toLocaleString(), { exact: true });
      const flush = () =>
        Promise.all([
          page.evaluate(
            () =>
              new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
          ),
          page.clock.runFor(80),
        ]);
      // An overflow names the outermost elements reaching past the frame, so a red run says why.
      const appOverflow = () =>
        frame.locator("body").evaluate((body) => {
          const document = body.ownerDocument;
          const limit = document.defaultView.innerWidth + 1;
          // An SVG clips its own content, so only the SVG itself can widen the page.
          const wide = [...body.querySelectorAll("*")].filter(
            (element) => !element.ownerSVGElement && element.getBoundingClientRect().right > limit,
          );
          return document.documentElement.scrollWidth <= limit
            ? ""
            : `; wider: ${wide
                .filter((element) => !wide.includes(element.parentElement))
                .slice(0, 5)
                .map(
                  (element) =>
                    `${element.tagName.toLowerCase()} "${(element.textContent ?? "").replace(/\s+/g, " ").slice(0, 60)}" right=${Math.round(element.getBoundingClientRect().right)} class=${String(element.className?.baseVal ?? element.className).slice(0, 80)}`,
                )
                .join(" | ")}`;
        });
      const shot = async (phase) => {
        const name = `pool-${width}-${phase}.png`;
        if (width === 390 && phase === "overview-before") {
          const body = frame.locator("body");
          const font = await body.evaluate((element) =>
            element.style.getPropertyValue("--font-sans"),
          );
          try {
            // System fallback fonts differ by platform; a wider face must keep every range usable.
            await body.evaluate((element) =>
              element.style.setProperty("--font-sans", "Verdana, sans-serif"),
            );
            await page.screenshot({
              path: join(directory, "pool-390-fallback-font.png"),
              fullPage: true,
            });
            const fallback = await appOverflow();
            assert.equal(
              fallback,
              "",
              `Pool app at 390: fallback font has no horizontal overflow${fallback}`,
            );
            const ranges = frame.getByRole("tablist", { name: "Range", exact: true });
            for (const tab of await ranges.getByRole("tab").all()) {
              await tab.scrollIntoViewIfNeeded();
              assert.ok(
                await tab.evaluate((element) => {
                  const rect = element.getBoundingClientRect();
                  return rect.left >= -1 && rect.right <= innerWidth + 1;
                }),
                "Every range option remains reachable at 390 with the fallback font",
              );
            }
            await ranges.evaluate((element) => {
              element.scrollLeft = 0;
            });
          } finally {
            await body.evaluate((element, value) => {
              if (value) element.style.setProperty("--font-sans", value);
              else element.style.removeProperty("--font-sans");
            }, font);
          }
        }
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
          `Pool shell at ${width}: no horizontal overflow`,
        );
        const overflow = await appOverflow();
        assert.equal(overflow, "", `Pool app at ${width}: no horizontal overflow${overflow}`);
        await page.screenshot({ path: join(directory, name), fullPage: true });
        screenshots.push(name);
      };
      yield* browserWork(async () => {
        await page.goto(
          `${browserOrigin}/org/${h.actors.organization.slug}/apps/${pool.id}?view=app`,
        );
        await frame.getByRole("heading", { name: "How much are we using?", exact: true }).waitFor();
        await page.getByRole("link", { name: "History", exact: true }).waitFor();
        await requestTotal(requestCount).waitFor();
        await updating().waitFor({ state: "hidden" });
        await flush();
        await shot("overview-before");
      });
      const overviewIdle = overviewReads();
      yield* browserWork(() => page.clock.runFor(6_100).then(flush));
      check(
        `Pool Overview at ${width}: unchanged virtual time over five seconds makes no Overview read`,
        overviewReads() - overviewIdle,
        0,
      );
      const overviewHold = h.fixture.scoped.holdOverview();
      yield* Effect.addFinalizer(() => Effect.sync(() => overviewHold.release()));
      const beforeOverview = overviewReads(),
        overviewModel = `synthetic-overview-${width}`;
      const overviewCommit = yield* browserWork(() =>
        h.fixture.scoped.commitRequest(overviewModel),
      );
      assert.ok(
        overviewCommit.changes.some(
          ({ scope, hint }) =>
            scope === `pool:${pool.id}` &&
            hint.resource === pool.id &&
            hint.topic === "pool-usage" &&
            BigInt(hint.revision) > 0n,
        ),
        "Overview refresh follows a real capture's actual app revision through the signed hosted bridge",
      );
      checks.push(`Pool Overview at ${width}: real SQL commit delivered through hosted native DO`);
      yield* browserWork(() => overviewHold.started);
      yield* browserWork(async () => {
        await updating().waitFor();
        check(
          `Pool Overview at ${width}: held refresh retains accepted request total`,
          await requestTotal(requestCount).isVisible(),
          true,
        );
        check(
          `Pool Overview at ${width}: held response cannot publish new request total`,
          await requestTotal(overviewCommit.count).count(),
          0,
        );
        await shot("overview-updating");
        overviewHold.release();
        await requestTotal(overviewCommit.count).waitFor();
        await updating().waitFor({ state: "hidden" });
        await flush();
        await shot("overview-after");
      });
      requestCount = overviewCommit.count;
      model = overviewModel;
      check(
        `Pool Overview at ${width}: one committed hint makes exactly one Overview read`,
        overviewReads() - beforeOverview,
        1,
      );
      const overviewQuiet = overviewReads();
      yield* browserWork(() => h.fixture.scoped.noop());
      yield* browserWork(() => page.clock.runFor(6_100).then(flush));
      check(
        `Pool Overview at ${width}: unchanged capture makes no Overview read`,
        overviewReads() - overviewQuiet,
        0,
      );
      yield* browserWork(() => h.fixture.scoped.duplicate());
      yield* browserWork(() => page.clock.runFor(6_100).then(flush));
      check(
        `Pool Overview at ${width}: duplicate committed revision makes no Overview read`,
        overviewReads() - overviewQuiet,
        0,
      );
      yield* browserWork(async () => {
        await page.getByRole("link", { name: "History", exact: true }).click();
        frame = page.frameLocator('[data-app-frames] iframe[src*="/history"]');
        await requestRow(model).waitFor();
        await updating().waitFor({ state: "hidden" });
        await flush();
        await shot("before");
      });
      const idle = historyReads();
      yield* browserWork(() => page.clock.runFor(6_100).then(flush));
      check(
        `Pool history at ${width}: unchanged virtual time over five seconds makes no history read`,
        historyReads() - idle,
        0,
      );
      const hold = h.fixture.scoped.holdHistory();
      yield* Effect.addFinalizer(() => Effect.sync(() => hold.release()));
      const before = historyReads(),
        nextModel = `synthetic-history-${width}`;
      const committed = yield* browserWork(() => h.fixture.scoped.commitRequest(nextModel));
      assert.ok(
        committed.changes.some(
          ({ scope, hint }) =>
            scope === `pool:${pool.id}` &&
            hint.resource === pool.id &&
            hint.topic === "pool-usage" &&
            BigInt(hint.revision) > 0n,
        ),
        "real capture's outbox publishes the actual app ID through the signed hosted bridge",
      );
      checks.push(`Pool history at ${width}: real SQL commit delivered through hosted native DO`);
      yield* browserWork(() => hold.started);
      yield* browserWork(async () => {
        await updating().waitFor();
        check(
          `Pool history at ${width}: held refresh retains accepted requests`,
          await requestRow(model).isVisible(),
          true,
        );
        check(
          `Pool history at ${width}: held response cannot publish the new record`,
          await requestRow(nextModel).count(),
          0,
        );
        await shot("updating");
        hold.release();
        await requestRow(nextModel).waitFor();
        await updating().waitFor({ state: "hidden" });
        await flush();
        await shot("after");
      });
      model = nextModel;
      requestCount = committed.count;
      check(
        `Pool history at ${width}: one committed hint makes exactly one request-history read`,
        historyReads() - before,
        1,
      );
      const quiet = historyReads();
      yield* browserWork(() => h.fixture.scoped.noop());
      yield* browserWork(() => page.clock.runFor(6_100).then(flush));
      check(
        `Pool history at ${width}: unchanged capture makes no request-history read`,
        historyReads() - quiet,
        0,
      );
      yield* browserWork(() => h.fixture.scoped.duplicate());
      yield* browserWork(() => page.clock.runFor(6_100).then(flush));
      check(
        `Pool history at ${width}: duplicate committed revision makes no request-history read`,
        historyReads() - quiet,
        0,
      );
      yield* browserWork(() => page.goto("about:blank"));
    }
    diagnostics.pool = { proved: true, widths: [1280, 390], engine: h.fixture.scoped.engine };
  }
  yield* accountTrafficProof({ h, database, browser, pool, saved, check, diagnostics, directory });
  yield* accountTrafficPrivacyProof({ h, database, browser, check, diagnostics, directory });
  check("browser has no uncaught product error", (diagnostics.pageErrors ??= []), []);
  return {
    complete: !accountsOnly,
    accountsProved: true,
    poolProved: !accountsOnly,
    checks,
    screenshots,
    syntheticOnly: true,
    diagnostics,
  };
});

try {
  const report = await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(runtime)));
  await writeFile(join(directory, "report.json"), JSON.stringify(report, null, 2) + "\n", {
    mode: 0o600,
  });
  console.log(
    JSON.stringify({
      complete: report.complete,
      accountsProved: true,
      poolProved: report.poolProved,
      notProved: report.diagnostics.notProved ?? [],
      directory,
    }),
  );
} catch (error) {
  // Reads still open when the proof stopped, for a wait that ran out (#2281).
  diagnostics.openReads = openReads();
  await writeFile(
    join(directory, "failure.json"),
    JSON.stringify(
      { complete: false, checks, screenshots, diagnostics, message: redactLogText(String(error)) },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  throw error;
}
