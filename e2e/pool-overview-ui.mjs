// The pool app's usage overview in a real browser: the actual pool app and the dashboard's kit,
// served by the hosted product, reading synthetic usage through the host's summary bridge. Every
// usage answer is synthetic and nothing leaves the fixture.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { Effect, Redacted, Schedule } from "effect";
import { root, runtime, until } from "./recipes/harness.mjs";
import { poolCloudHarness } from "./recipes/pool-cloud-harness.mjs";
import { cloudLocks } from "../.upstream/e2e/support/cloud-locks.ts";
import { Target } from "../.upstream/e2e/support/platform.ts";
import {
  capacityReply,
  historyReply,
  importedLabel,
  personalReply,
  retainedFirstAt,
  seriesReply,
  summaryReply,
} from "./pool-overview-usage.mjs";

const { chromium } = createRequire(join(root, ".upstream/package.json"))("playwright");
const directory = resolve(
  process.argv[2] ?? join(root, ".generated/pool-overview-ui", randomBytes(6).toString("hex")),
);
// "after" checks the overview; "before" only records how the current pool app looks; "red" runs
// the correction checks against an older app and records each first failure.
const phase = ["before", "red"].includes(process.argv[3]) ? process.argv[3] : "after";
await mkdir(directory, { recursive: true, mode: 0o700 });
process.chdir(join(root, ".upstream"));
const checks = [];
const checked = (name, actual, expected) => {
  assert.deepEqual(actual, expected, name);
  checks.push(name);
};
// The red phase keeps going after a failed correction so one run records each first failure.
const reds = [];
const section = (name, effect) =>
  phase === "red"
    ? effect.pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => reds.push({ section: name, failure: String(cause).slice(0, 600) })),
        ),
      )
    : effect;
const page = (fn) => Effect.promise(fn);
const diagnostics = {};
const screenFrame = '[data-app-frames] iframe:not([src*="/history"])';
const historyFrame = '[data-app-frames] iframe[src*="/history"]';

const program = Effect.gen(function* () {
  const h = yield* poolCloudHarness(directory, {
    resets: true,
    catalogProviders: ["openai", "anthropic", "xai"],
  });
  const identity = yield* h.request("GET", "/api/auth/get-session");
  const pool = yield* until(
    h.request("GET", `${h.prefix}/apps`),
    (apps) => apps.some((app) => app.name === `${identity.user.name}'s pool`),
    "native pool provisioning did not finish",
  ).pipe(Effect.map((apps) => apps.find((app) => app.name === `${identity.user.name}'s pool`)));
  yield* until(
    h.request("GET", `${h.appPath(pool.id)}/accounts/app`),
    (links) => links.some((link) => link.requirement === "pool" && link.hostManaged),
    "pool access not linked",
  );
  // One real account with banked resets, so capacity and the per-lab reset label have a source.
  const providerApp = yield* h.request("POST", `${h.prefix}/apps/install`, {
    entry: "provider-openai",
    name: "Synthetic openai",
  });
  const id = "synthetic-codex-overview";
  h.fixture.prepareAcquisition(null, id, "codex", 3);
  const pending = yield* h.request(
    "POST",
    `${h.appPath(providerApp.id)}/accounts/app/openai/connections`,
    { destination: { kind: "shared", audience: { kind: "everyone" } } },
  );
  const connection = `${h.prefix}/connections/${pending.id}/interactive`;
  yield* h.request("POST", `${connection}/start`, { method: "codex" });
  const saved = yield* h.request("GET", `${connection}/status`);
  checked("the synthetic account saves through the real host", saved.state, "connected");
  yield* h.request("PUT", `${h.appPath(pool.id)}/accounts/app/openai/${saved.account.id}`);
  const account = `${h.prefix}/accounts/${saved.account.id}`;
  yield* until(
    h.raw(
      "owner",
      "GET",
      `${h.prefix}/pools/${pool.id}/accounts/${saved.account.id}/reset-credits`,
    ),
    (response) => response.status === 200,
    "saved account membership did not reach the backend",
  );
  yield* h.request("PATCH", account, { label: "Synthetic Codex" });
  yield* h.request("POST", `${account}/observations/refresh`);
  yield* until(
    h.request("GET", `${account}/observations`),
    (view) =>
      view.reports.some((report) =>
        report.result?.observation.balances.some((balance) => balance.unit === "resets"),
      ),
    "the account's reading has no banked resets",
  );

  const grokApp = yield* h.request("POST", `${h.prefix}/apps/install`, {
    entry: "provider-xai",
    name: "Synthetic xAI",
  });
  h.fixture.prepareAcquisition(null, "synthetic-grok-overview", "xai", 0);
  const grokPending = yield* h.request(
    "POST",
    `${h.appPath(grokApp.id)}/accounts/app/xai/connections`,
    { destination: { kind: "shared", audience: { kind: "everyone" } } },
  );
  const grokConnection = `${h.prefix}/connections/${grokPending.id}/interactive`;
  yield* h.request("POST", `${grokConnection}/start`, { method: "xai" });
  const grokSaved = yield* until(
    h.request("GET", `${grokConnection}/status`),
    (entry) => entry.state === "connected",
    "the Grok connection did not finish",
  );
  checked("the Grok account saves through the real host", grokSaved.state, "connected");
  yield* h.request("PUT", `${h.appPath(pool.id)}/accounts/app/xai/${grokSaved.account.id}`);
  yield* until(
    h.call(pool.id, "view"),
    (view) => {
      const value = view?.value ?? view?.result ?? view?.data ?? view;
      return value?.accounts?.some((entry) => entry.provider === "xai");
    },
    "the pool has not listed its Grok account",
  );

  // The worker keys an in-pool account by the pool's own account ID, the one its view lists.
  const poolView = yield* h.call(pool.id, "view");
  const unwrap = (value) =>
    value && typeof value === "object" && !Array.isArray(value.accounts)
      ? unwrap(value.value ?? value.result ?? value.data)
      : value;
  const listed = unwrap(poolView)?.accounts ?? [];
  diagnostics.poolViewShape = Object.keys(poolView ?? {});
  const inPool = listed.find((entry) => entry.provider === "codex");
  assert.ok(inPool, "the pool lists its account");
  diagnostics.poolAccounts = listed.map((entry) => ({
    id: entry.id === saved.account.id ? "host id" : entry.id ? "pool id" : null,
    native: entry.nativeAccountId === saved.account.id,
    label: entry.label,
  }));
  diagnostics.nativeView = inPool.nativeView?.state ?? "absent";
  diagnostics.nativeBinding =
    inPool.nativeAccountId === undefined
      ? "none"
      : inPool.nativeAccountId === null
        ? "withheld"
        : "bound";
  // History names come from the host's current members; a former member and imports stay unnamed.
  const people = {
    member: createHash("sha256").update(identity.user.id).digest("hex"),
    former: createHash("sha256").update("former-member").digest("hex"),
  };
  const usage = h.fixture.usage;
  const summaryReads = [];
  diagnostics.summaryReads = summaryReads;
  usage.respond = (route, payload) => {
    if (route === "/pool/v1/usage/summary") {
      const input = payload.input ?? payload;
      summaryReads.push({ at: Date.now(), from: input.from, to: input.to, by: input.by });
      return summaryReply(input);
    }
    if (route === "/pool/v1/usage/series") return seriesReply(payload, inPool?.id ?? null, people);
    if (route === "/pool/v1/usage/personal-overview") return personalReply(payload);
    // Anything else, including the legacy overview, is counted and then refused.
    return undefined;
  };
  const capacityAsks = [];
  usage.capacity = (url) => {
    capacityAsks.push({
      days: Number(url.searchParams.get("days")),
      to: Number(url.searchParams.get("to")),
    });
    return capacityReply(url);
  };
  usage.history = (url) => historyReply(url, people);
  const calls = (route) => usage.calls.filter((call) => call.route === `/pool/v1/usage/${route}`);

  const browser = yield* Effect.acquireRelease(
    Effect.promise(() => chromium.launch({ headless: true })),
    (browser) => Effect.promise(() => browser.close()),
  );
  const context = yield* Effect.promise(() =>
    browser.newContext({
      viewport: { width: 1280, height: 900 },
      colorScheme: "light",
      recordVideo: { dir: join(directory, "video"), size: { width: 1280, height: 900 } },
    }),
  );
  yield* Effect.addFinalizer(() => Effect.promise(() => context.close()));
  yield* page(() =>
    context.route("**/brand/fonts/*", async (route) => {
      const name = new URL(route.request().url()).pathname.split("/").at(-1);
      assert.ok(["geist-sans.woff2", "geist-mono.woff2"].includes(name));
      await route.fulfill({
        contentType: "font/woff2",
        body: await readFile(
          join(root, ".upstream/packages/ui/src/implementation/styles/fonts", name),
        ),
      });
    }),
  );
  const owner = yield* Effect.promise(() => context.newPage());
  owner.setDefaultTimeout(phase === "red" ? 8_000 : 30_000);
  // Every request the pages send, by path only, with its time: the browser half of the inventory.
  const browserRequests = [];
  const started = Date.now();
  owner.on("request", (request) => {
    // A request from a frame with no address yet has no document to attribute it to.
    const where = (text) => URL.parse(text ?? "")?.pathname ?? "";
    const path = where(request.url());
    if (path.startsWith("/_executor/") || path.startsWith("/api/"))
      browserRequests.push({
        at: Date.now() - started,
        method: request.method(),
        path,
        document: where(request.frame()?.url()),
      });
  });
  const cookies = Redacted.value(yield* h.actors.owner.cookies);
  yield* Effect.promise(() => context.addCookies([...cookies]));
  const screen = owner.frameLocator(screenFrame);
  const app = `${h.origin}/org/${h.actors.organization.slug}/apps/${pool.id}`;
  // Finite CSS transitions only: a screenshot waits for every running animation to end.
  const settled = (frame) =>
    frame.locator("body").evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          // A loading pulse repeats forever; only finite transitions are waited for.
          .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
          // A transition cancelled by a resize is settled too; its promise rejects.
          .map((animation) => animation.finished.catch(() => undefined)),
      ),
    );
  // The outermost elements reaching past the frame's width, or "" when the page fits.
  const overflowAt = (frame) =>
    frame.locator("body").evaluate((body) => {
      const width = document.documentElement.clientWidth;
      if (document.documentElement.scrollWidth <= width) return "";
      // An SVG clips its own content, so only the SVG itself can widen the page.
      const wide = [...body.querySelectorAll("*")].filter(
        (element) => !element.ownerSVGElement && element.getBoundingClientRect().right > width + 1,
      );
      return wide
        .filter((element) => !wide.includes(element.parentElement))
        .slice(0, 5)
        .map(
          (element) =>
            `${element.tagName.toLowerCase()} "${(element.textContent ?? "").replace(/\s+/g, " ").slice(0, 60)}" right=${Math.round(element.getBoundingClientRect().right)} class=${String(element.className?.baseVal ?? element.className).slice(0, 80)}`,
        )
        .join(" | ");
    });
  // System fallback fonts differ by platform; a wider face must not widen the page either.
  const fallbackOverflowAt = async (frame) => {
    const body = frame.locator("body");
    const font = await body.evaluate((element) => {
      const previous = element.style.getPropertyValue("--font-sans");
      element.style.setProperty("--font-sans", "Verdana, sans-serif");
      return previous;
    });
    try {
      await settled(frame);
      return await overflowAt(frame);
    } finally {
      await body.evaluate((element, previous) => {
        if (previous) element.style.setProperty("--font-sans", previous);
        else element.style.removeProperty("--font-sans");
      }, font);
    }
  };
  // A failed fit names what reaches past the frame, so a red run says why.
  const fits = (name, wide) => checked(wide === "" ? name : `${name}: ${wide}`, wide, "");
  const shoot = (name, frame, anchor) =>
    Effect.gen(function* () {
      for (const scheme of ["light", "dark"])
        for (const [width, height] of [
          [1280, 900],
          [390, 844],
        ]) {
          yield* page(() => owner.emulateMedia({ colorScheme: scheme }));
          yield* page(() => owner.setViewportSize({ width, height }));
          yield* page(() => settled(frame));
          // Phone width has a side gutter and no horizontal page scroll. Content an SVG clips
          // doesn't scroll the page, so the page's own scroll width decides.
          if (width === 390 && phase === "after") {
            const wide = yield* page(() => overflowAt(frame));
            diagnostics[`${name}-${scheme}-wider`] = wide;
            fits(`${name} has no horizontal scroll at 390 in ${scheme}`, wide);
            if (frame === screen && scheme === "dark")
              fits(
                `${name} has no horizontal scroll at 390 with a fallback font`,
                yield* page(() => fallbackOverflowAt(frame)),
              );
          }
          yield* page(() =>
            anchor === undefined
              ? frame.locator("body").evaluate(() => window.scrollTo(0, 0))
              : frame.locator(anchor).evaluate((element) => {
                  window.scrollTo(0, 0);
                  element.scrollIntoView({ block: "start" });
                }),
          );
          yield* page(() =>
            owner.screenshot({ path: join(directory, `${phase}-${name}-${width}-${scheme}.png`) }),
          );
        }
      yield* page(() => owner.emulateMedia({ colorScheme: "light" }));
      yield* page(() => owner.setViewportSize({ width: 1280, height: 900 }));
    });

  // A visible owner pool can precede another member's account and app commits.
  // Run initial setup through the dispatcher before exact read-count measurements.
  const database = yield* cloudLocks.pipe(
    Effect.provideService(Target, { directory: h.runtimeDirectory }),
  );
  yield* database.run({
    sql: `update hosted_provisioning set available_at = now()
      where organization_id = $1 and kind in ('team', 'member')
      and id not like 'basalt-%' and status = 'queued'`,
    params: [h.actors.organization.id],
  });
  yield* h.request("POST", "/api/onboarding/prepare", {});
  yield* database
    .run({
      sql: `select id, kind, status from hosted_provisioning where organization_id = $1
      and kind in ('team', 'member') and id not like 'basalt-%' order by id`,
      params: [h.actors.organization.id],
    })
    .pipe(
      Effect.flatMap((rows) => {
        diagnostics.initialProvisioning = rows;
        const blocked = rows.filter((row) => row.status !== "succeeded");
        return rows.some((row) => row.kind === "team") && blocked.length === 0
          ? Effect.void
          : Effect.fail(
              `Initial provisioning is unfinished for ${h.actors.organization.id}: ${JSON.stringify(blocked)}`,
            );
      }),
      Effect.retry({ schedule: Schedule.spaced("25 millis"), times: 600 }),
    );

  // The first minute tick enqueues rollout work and advances heads even before those jobs run.
  // Finish that startup maintenance before measuring reads for the controls below.
  yield* Effect.promise(async () => {
    const response = await fetch(
      `${h.origin}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent("* * * * *")}`,
    );
    assert.equal(response.status, 200, "the initial maintenance tick succeeds");
    await response.text();
  });

  const before = usage.requests.length;
  yield* page(() =>
    owner
      .goto(`${app}?view=app`)
      .then(() => screen.locator("h1").first().waitFor({ timeout: 60_000 })),
  );
  if (phase === "before") {
    // The red half of the negative control: the current app has no usage overview and reads the
    // legacy overview instead of the summary.
    // The current app keeps retrying a refused read, so it never goes idle; its heading and
    // its first legacy read mark the settled first screen.
    yield* until(
      Effect.sync(() => calls("overview")),
      (list) => list.length > 0,
      "the current app never read its legacy overview",
    );
    yield* page(() => screen.getByRole("heading", { name: "Overview", exact: true }).waitFor());
    yield* shoot("overview", screen);
    const red = {
      overviewHeading: yield* page(() =>
        screen.getByRole("heading", { name: "How much are we using?", exact: true }).count(),
      ),
      legacyCalls: calls("overview").length,
      summaryCalls: calls("summary").length,
      hostHistoryTab: yield* page(() =>
        owner.getByRole("link", { name: "History", exact: true }).count(),
      ),
    };
    diagnostics.requests = usage.requests.slice(before);
    return { checks, phase, red, requests: diagnostics.requests };
  }

  // One refresh is one summary read plus the existing capacity read; the legacy read never runs.
  const heading = screen.getByRole("heading", { name: "How much are we using?", exact: true });
  const summaryUpdating = heading.locator("..").getByRole("status");
  yield* page(() => heading.waitFor());
  yield* page(() => screen.getByText("Where it's heading").waitFor());
  yield* page(() =>
    screen.getByRole("heading", { name: "Do we have enough accounts?", exact: true }).waitFor(),
  );
  // Revision streams stay open; accepted content and a finished refresh mark readiness.
  const enough = screen.getByRole("region", { name: "Do we have enough accounts?", exact: true });
  yield* page(() =>
    enough
      .getByRole("listitem")
      .first()
      .getByText(/weekly left|reading/u)
      .waitFor(),
  );
  yield* page(() => summaryUpdating.waitFor({ state: "hidden" }));
  const loaded = usage.requests.slice(before);
  diagnostics.initialRequests = loaded;
  const input = (index) => {
    const call = calls("summary").at(index);
    return call?.payload.input ?? call?.payload;
  };
  const accountReads = () =>
    calls("series").filter((call) => call.payload.input?.by?.includes("account"));
  checked("the first load reads the summary once", calls("summary").length, 1);
  checked("the first load reads capacity once", capacityAsks.length, 1);
  checked("the first load never reads the legacy overview", calls("overview").length, 0);
  checked("collapsed labs read no account detail", accountReads().length, 0);
  checked("the summary read asks for labs", input(0).by, "provider");
  checked("capacity ends at the summary's exact end", capacityAsks[0].to, Date.parse(input(0).to));
  // Current incidents only: a client hang-up (499) is not a pool failure.
  checked(
    "the alert counts only real failures in the last hour",
    (yield* page(() => screen.getByRole("alert").first().innerText())).includes(
      "3 of 40 requests in the last hour failed",
    ),
    true,
  );

  yield* section(
    "the mock's legend line",
    Effect.gen(function* () {
      const text = yield* page(() => screen.locator("body").innerText());
      checked(
        "an import certificate names its span and its verified request count",
        /Imported from CLIProxyAPI · \d{1,2} [A-Z][a-z]{2} – \d{1,2} [A-Z][a-z]{2}, [\d.]+[KM]? requests/u.test(
          text,
        ),
        true,
      );
      checked(
        "the top carries no standing status block or capture chips",
        /Recorded real-request success|Capture unproven|completeness not certified|Bring your usage with you/u.test(
          text,
        ),
        false,
      );
    }),
  );
  const tokensTile = () =>
    page(() => screen.getByRole("region", { name: "Tokens", exact: true }).innerText());
  yield* section(
    "a whole token total claims no subset",
    Effect.gen(function* () {
      // The 90-day fixture is sparse: only its last week answers, and no request there lacks tokens.
      const tokens = yield* tokensTile();
      checked(
        "a fully counted token total reads plainly",
        tokens.includes("≥") || /known for all but/u.test(tokens),
        false,
      );
      // Plain, not blank: the tile shows the whole total in the mock's short form ("160B").
      const counted = summaryReply(input(0))
        .daily.flatMap((group) => group.buckets)
        .reduce((sum, bucket) => sum + Number(bucket.details.tokens.total.sum), 0);
      const whole = new Intl.NumberFormat("en", {
        notation: "compact",
        maximumSignificantDigits: 3,
      })
        .format(counted)
        .replace("K", "k");
      checked("a fully counted token total shows its figure", tokens.includes(whole), true);
    }),
  );
  yield* shoot("overview", screen);

  // The metric is the page's own choice; it never reads again.
  yield* page(() => screen.getByRole("tab", { name: "Tokens", exact: true }).click());
  yield* page(() =>
    screen.getByRole("heading", { name: "Tokens per day by lab", exact: true }).waitFor(),
  );
  checked("switching the metric reads nothing", calls("summary").length, 1);

  yield* section(
    "breakdown switch keeps the answered bounds",
    Effect.gen(function* () {
      const capacityBefore = capacityAsks.length;
      yield* page(() => screen.getByRole("tab", { name: "Model", exact: true }).click());
      yield* page(() => screen.getByRole("heading", { name: "By model", exact: true }).waitFor());
      checked("a model breakdown is one more summary read", calls("summary").length, 2);
      checked("a model breakdown reads no capacity", capacityAsks.length, capacityBefore);
      checked("that read asks for models", input(1).by, "model");
      checked(
        "the model read keeps the paired lab answer's exact bounds",
        [input(1).from, input(1).to],
        [input(0).from, input(0).to],
      );
      checked(
        "an unrecorded model stays unknown",
        (yield* page(() => screen.getByText("Unknown model").count())) > 0,
        true,
      );
    }),
  );
  yield* shoot("models", screen);
  yield* page(() => screen.getByRole("tab", { name: "Lab", exact: true }).click());
  yield* page(() => screen.getByRole("heading", { name: "By lab", exact: true }).waitFor());
  yield* page(() => screen.getByRole("tab", { name: "Est. cost", exact: true }).click());

  const toggles = screen.getByRole("button", { name: /^Accounts/u });
  const summaryCount = (count) =>
    Effect.gen(function* () {
      yield* until(
        Effect.sync(() => calls("summary")),
        (list) => list.length === count,
        `the summary was not read ${count} times`,
      );
      // A dispatched request has not yet passed its revision fence or updated the drilldown.
      yield* page(() =>
        screen.locator(`[data-summary-as-of=${JSON.stringify(input(-1).to)}]`).waitFor(),
      );
      yield* page(() =>
        screen
          .getByRole("status")
          .filter({ hasText: "Reading accounts…" })
          .first()
          .waitFor({ state: "hidden" }),
      );
    });
  // The overview opens on 90 days like the approved mock; the drilldown checks start from 7.
  yield* page(() => summaryUpdating.waitFor({ state: "hidden" }));
  const opened = calls("summary").length;
  yield* page(() => screen.getByRole("tab", { name: "7 days", exact: true }).click());
  yield* summaryCount(opened + 1);
  yield* section(
    "known-subset tokens and gapped sparks",
    Effect.gen(function* () {
      // The 7-day fixture has one Codex day missing 4 token counts and one day with no price.
      const tokens = yield* tokensTile();
      checked(
        "a partly counted token total says it is a known subset",
        tokens.includes("≥") && /known for all but 4 requests/u.test(tokens),
        true,
      );
      checked(
        "an unpriced day breaks the cost sparkline instead of dipping to zero",
        yield* page(() =>
          screen
            .getByRole("region", { name: "Est. cost", exact: true })
            .locator("polyline")
            .count(),
        ),
        2,
      );
    }),
  );
  yield* section(
    "shared drilldown follows the range",
    Effect.gen(function* () {
      checked("both labs offer their accounts", yield* page(() => toggles.count()), 2);
      yield* page(() => toggles.nth(1).click());
      yield* page(() => screen.getByText(importedLabel).waitFor());
      checked("opening a lab reads every account page once", accountReads().length, 2);
      checked(
        "the merged page keeps the imported account's own label",
        yield* page(() => screen.getByText(importedLabel).count()),
        1,
      );
      yield* page(() => screen.getByText("Imported only").first().waitFor());
      yield* page(() => screen.getByText("No account recorded").waitFor());
      yield* page(() => screen.getByText("Unattributed").first().waitFor());
      yield* page(() => toggles.nth(0).click());
      yield* page(() => screen.getByText(inPool.label, { exact: true }).first().waitFor());
      checked("a second lab reuses the same account read", accountReads().length, 2);

      // An open lab reads again for a new range by itself, pinned to the answered bounds.
      const summaries = calls("summary").length;
      yield* page(() => screen.getByRole("tab", { name: "30 days", exact: true }).click());
      yield* summaryCount(summaries + 1);
      yield* until(
        Effect.sync(accountReads),
        (reads) =>
          reads.length === 4 &&
          reads
            .slice(-2)
            .every(
              (read) =>
                read.payload.input.from === input(-1).from &&
                read.payload.input.to === input(-1).to,
            ),
        "the open labs did not read both account pages for the new range",
      );
      yield* page(() => screen.getByText(importedLabel).waitFor());
      checked("open labs read their accounts again for the new range", accountReads().length, 4);
      // The 30-day answer is sparse: only its last week has usage. The daily average still
      // spreads over all 30 calendar days instead of over the days that happened to return rows.
      const sparse = summaryReply(input(-1));
      const spent = sparse.daily
        .flatMap((group) => group.buckets)
        .reduce(
          (sum, bucket) =>
            sum +
            (bucket.details?.apiEstimate.status === "available"
              ? Number(bucket.details.apiEstimate.amount)
              : 0),
          0,
        );
      // The tile's short figure, as the approved mock writes it: "$778", "$12.40", "$1.2k".
      const average = spent / 30;
      const perDay =
        average >= 1e3
          ? `$${(average / 1e3).toFixed(1)}k`
          : average >= 100
            ? `$${Math.round(average)}`
            : `$${average.toFixed(2)}`;
      checked(
        "a sparse 30-day range averages over all 30 calendar days",
        (yield* page(() =>
          screen.getByRole("region", { name: "Est. cost per day", exact: true }).innerText(),
        )).includes(perDay),
        true,
      );
      const read = accountReads().at(-1).payload.input;
      checked(
        "account reads pin to the answered summary bounds",
        [read.from, read.to],
        [input(-1).from, input(-1).to],
      );
      // A range whose accounts outrun the page budget says so instead of looking complete.
      yield* page(() => screen.getByRole("tab", { name: "90 days", exact: true }).click());
      yield* summaryCount(summaries + 2);
      yield* page(() =>
        screen
          .getByText(/Accounts are partial/u)
          .first()
          .waitFor(),
      );
      checked("an overflowing account read stops at its page budget", accountReads().length, 24);
      yield* page(() => screen.getByRole("tab", { name: "7 days", exact: true }).click());
      yield* summaryCount(summaries + 3);
      yield* page(() => screen.getByText(importedLabel).waitFor());
    }),
  );

  yield* section(
    "since the first retained request",
    Effect.gen(function* () {
      const summaries = calls("summary").length;
      const pairs = capacityAsks.length;
      yield* page(() => screen.getByRole("tab", { name: "Since September", exact: true }).click());
      yield* summaryCount(summaries + 1);
      // Capacity is read beside the summary; wait for it rather than for a fixed time.
      yield* until(
        Effect.sync(() => capacityAsks.length),
        (count) => count === pairs + 1,
        "the since-start range did not read capacity once",
      );
      const asked = input(-1);
      // Zurich midnight of 3 September, still summer time.
      const firstDay = retainedFirstAt.slice(0, 10);
      checked(
        "the since-start range starts at the first retained Zurich day",
        asked.from,
        new Date(`${firstDay}T00:00:00+02:00`).toISOString(),
      );
      checked("it is the retained start, not the training coverage", firstDay.slice(5), "09-03");
      const pair = capacityAsks.at(-1);
      checked("capacity pairs with the same end", pair.to, Date.parse(asked.to));
      checked(
        "capacity covers the same whole days",
        pair.days,
        Math.ceil((Date.parse(asked.to) - Date.parse(asked.from)) / 86_400_000),
      );
      yield* page(() => screen.getByText(/the day of the first retained request/u).waitFor());
      yield* shoot("since", screen);
      yield* page(() => screen.getByRole("tab", { name: "7 days", exact: true }).click());
      yield* summaryCount(summaries + 2);
      yield* page(() => screen.getByText(importedLabel).waitFor());
    }),
  );

  // Producer forecasts only; a lab without enough weeks is Learning and says what it waits for.
  yield* page(() =>
    screen
      .getByText(/Needs \d+ more full weeks? of records: it learns from the last 4 full weeks/u)
      .first()
      .waitFor(),
  );
  checked(
    "a learning forecast carries the mock's Learning chip",
    (yield* page(() => screen.getByText("Learning", { exact: true }).count())) > 0,
    true,
  );
  checked(
    "the forecast distinguishes missing records from unknown metric values",
    (yield* page(() =>
      screen
        .getByText(/the week of 2 Nov has 1 day with no records and 1 day with unknown /u)
        .count(),
    )) > 0,
    true,
  );
  checked(
    "a forecast shows the producer's confidence",
    (yield* page(() => screen.getByText("Medium confidence").count())) > 0,
    true,
  );
  yield* page(() => screen.getByRole("heading", { name: "When we use it", exact: true }).waitFor());

  // This harness's pool account has no native source binding, so its provider returned no health:
  // the row says so plainly, and imported or unattributed usage never claims live health.
  yield* section(
    "unavailable account health",
    Effect.gen(function* () {
      checked(
        "the pool view returned no provider health in this harness",
        diagnostics.nativeView,
        "absent",
      );
      yield* page(() =>
        screen
          .locator("#accounts-codex")
          .getByText("Health unavailable", { exact: true })
          .waitFor(),
      );
      checked(
        "imported and unattributed usage shows no account health",
        yield* page(() =>
          screen.locator("#accounts-claude").getByText("Health unavailable").count(),
        ),
        0,
      );
    }),
  );

  // Capacity renders the pool's own verdict from its history, in the lab's own unit.
  checked(
    "capacity reads its history without an error",
    yield* page(() => screen.getByText("This pool endpoint does not exist.").count()),
    0,
  );
  const openai = enough.getByRole("listitem", { name: "OpenAI", exact: true });
  yield* page(() => openai.waitFor());
  checked(
    "no reset can be spent from the overview",
    yield* page(() => screen.getByRole("button", { name: /use reset/iu }).count()),
    0,
  );
  yield* section(
    "banked resets counted in their lab's row, without model limits",
    Effect.gen(function* () {
      checked(
        "the App tab has no model-limit section",
        yield* page(() =>
          screen.getByRole("region", { name: "Model limits", exact: true }).count(),
        ),
        0,
      );
      for (const width of [1280, 390]) {
        yield* page(() => owner.setViewportSize({ width, height: 900 }));
        checked(
          `the lab's row counts its banked resets by kind at ${width}px`,
          /\bresets?\b.*available/u.test(
            (yield* page(() => enough.innerText())).replaceAll("\n", " "),
          ),
          true,
        );
        checked(
          `the capacity rows stay within the viewport at ${width}px`,
          yield* page(() =>
            owner.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
          ),
          true,
        );
      }
      yield* page(() => owner.setViewportSize({ width: 1280, height: 900 }));
    }),
  );
  yield* section(
    "every lab's row reads in accounts' worth on a phone",
    Effect.gen(function* () {
      for (const scheme of ["light", "dark"]) {
        yield* page(() => owner.emulateMedia({ colorScheme: scheme }));
        yield* page(() => owner.setViewportSize({ width: 390, height: 844 }));
        yield* page(() => settled(screen));
        yield* page(() => enough.scrollIntoViewIfNeeded());
        yield* page(() =>
          owner.screenshot({ path: join(directory, `${phase}-enough-390-${scheme}.png`) }),
        );
        const text = yield* page(() => enough.innerText());
        checked(
          `no lab unit or plan multiplier surfaces at 390 in ${scheme}`,
          /account-eq|Grok Pro account|Pro-eq|Plus-eq|multiplier/u.test(text),
          false,
        );
        checked(
          `the capacity rows keep the page within 390 px in ${scheme}`,
          yield* page(() =>
            screen
              .locator("body")
              .evaluate(
                () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
              ),
          ),
          true,
        );
      }
      yield* page(() => owner.emulateMedia({ colorScheme: "light" }));
      yield* page(() => owner.setViewportSize({ width: 1280, height: 900 }));
    }),
  );
  yield* shoot("drilldown", screen, "#usage-breakdown-heading");
  yield* section(
    "hourly heatmap values on a phone",
    Effect.gen(function* () {
      yield* page(() => owner.setViewportSize({ width: 390, height: 844 }));
      const toggle = screen.getByRole("button", { name: "Show hourly values", exact: true });
      yield* page(() => toggle.scrollIntoViewIfNeeded().then(() => toggle.click()));
      const hours = screen.getByRole("list", { name: "Hourly values", exact: true });
      const known = yield* page(() =>
        hours.getByRole("listitem").filter({ hasText: "Mon 10:00" }).innerText(),
      );
      checked("a phone reads a known hour's value", /2K tokens an hour/u.test(known), true);
      const unknown = yield* page(() =>
        hours.getByRole("listitem").filter({ hasText: "Wed 12:00" }).innerText(),
      );
      checked(
        "a phone reads an unrecorded hour as unknown",
        unknown.includes("Tokens not recorded"),
        true,
      );
      checked(
        "the hourly list keeps the page within a phone's width",
        yield* page(() =>
          screen
            .locator("body")
            .evaluate(
              () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
            ),
        ),
        true,
      );
      yield* page(() => owner.setViewportSize({ width: 1280, height: 900 }));
    }),
  );
  yield* shoot("forecast", screen, "#forecast-heading");
  yield* shoot("capacity", screen, "#enough-heading");

  // History: the host's own tab, opened already filtered, loaded with authorized names.
  const historyScreen = owner.frameLocator(historyFrame);
  const historyLoaded = () =>
    historyScreen.getByRole("heading", { name: "Requests", exact: true }).waitFor();
  yield* section(
    "failures open History loaded and filtered",
    Effect.gen(function* () {
      const summaries = calls("summary").length;
      yield* page(() =>
        screen.getByRole("button", { name: "See them in History", exact: true }).click(),
      );
      yield* page(historyLoaded);
      checked(
        "the History document carries the failure filter",
        (yield* page(() => owner.locator(historyFrame).getAttribute("src"))).includes(
          "status=failed",
        ),
        true,
      );
      yield* page(() =>
        historyScreen
          .getByRole("status", { name: "History filters", exact: true })
          .getByText("Failed requests")
          .waitFor(),
      );
      const listed = yield* page(() =>
        historyScreen.getByRole("region", { name: "Request history", exact: true }).innerText(),
      );
      checked(
        "only failed requests are listed",
        listed.includes("Failed") && !listed.includes("Completed"),
        true,
      );
      checked(
        "a current member is named from the host's directory",
        (yield* page(() => historyScreen.getByText(identity.user.name).count())) > 0,
        true,
      );
      yield* shoot("history", historyScreen);
      yield* page(() => owner.goBack().then(() => heading.waitFor()));
      checked(
        "Back returns to the kept overview without reading it again",
        calls("summary").length,
        summaries,
      );
      checked(
        "the kept overview keeps its open labs",
        yield* page(() => screen.getByText(importedLabel).count()),
        1,
      );
    }),
  );
  // The approved By lab table has no per-lab History button; History is a host tab. A lab's History
  // stays a link: the host's page search, written as the app's own navigation writes it, carrying
  // the lab and the shown summary's days.
  const labHistory = () =>
    `${app}?${new URLSearchParams({
      page: "history",
      pageSearch: JSON.stringify({
        lab: "codex",
        from: input(-1).from.slice(0, 10),
        to: input(-1).to.slice(0, 10),
      }),
    })}`;
  yield* section(
    "a lab's History link opens filtered and survives a reload",
    Effect.gen(function* () {
      checked(
        "the By lab table has no per-row History button",
        yield* page(() => screen.getByRole("button", { name: "History", exact: true }).count()),
        0,
      );
      yield* page(() => owner.goto(labHistory()));
      yield* page(historyLoaded);
      const filters = historyScreen.getByRole("status", { name: "History filters", exact: true });
      yield* page(() => filters.getByText("ChatGPT").waitFor());
      yield* page(() => owner.reload());
      yield* page(historyLoaded);
      yield* page(() => filters.getByText("ChatGPT").waitFor());
      checks.push("a reload keeps History's filters and loads again");
    }),
  );
  yield* section(
    "sparse failures page through every source page",
    Effect.gen(function* () {
      // The host carries page filters set through navigation, so enter from the alert, then widen
      // to every retained day while keeping the failure filter.
      yield* page(() => owner.goto(`${app}?view=app`).then(() => heading.waitFor()));
      yield* page(() =>
        screen.getByRole("button", { name: "See them in History", exact: true }).click(),
      );
      yield* page(historyLoaded);
      yield* page(() =>
        historyScreen.getByRole("radio", { name: "All retained", exact: true }).click(),
      );
      yield* page(historyLoaded);
      const rows = historyScreen
        .getByRole("region", { name: "Request history", exact: true })
        .locator("tbody tr");
      // The first source page holds 2 of the 6 failures; two more pages hold the rest.
      yield* until(
        page(() => rows.count()),
        (count) => count === 2,
        "the first loaded page did not list its two failures",
      );
      const before = usage.log.filter(
        (entry) => entry.route === "GET /pool/v1/usage/history",
      ).length;
      yield* page(() => historyScreen.getByRole("button", { name: "Next", exact: true }).click());
      yield* until(
        page(() => rows.count()),
        (count) => count === 6,
        "Next did not gather the remaining failures",
      );
      checked(
        "Next read the remaining source pages once",
        usage.log.filter((entry) => entry.route === "GET /pool/v1/usage/history").length - before,
        2,
      );
      checked(
        "with the source exhausted, Next is done",
        yield* page(() =>
          historyScreen.getByRole("button", { name: "Next", exact: true }).isDisabled(),
        ),
        true,
      );
    }),
  );
  yield* page(() =>
    owner
      .goto(`${app}?page=history`)
      .then(() =>
        historyScreen.getByRole("heading", { name: "Usage history", exact: true }).waitFor(),
      ),
  );
  yield* page(historyLoaded);
  yield* page(() =>
    historyScreen
      .getByText(/retained records/u)
      .first()
      .waitFor(),
  );
  checks.push("a direct link opens History loaded");
  yield* section(
    "unfiltered History keeps unknown people unnamed",
    Effect.gen(function* () {
      checked(
        "a former member stays unnamed",
        (yield* page(() => historyScreen.getByText("Name unavailable").count())) > 0,
        true,
      );
      yield* shoot("history-all", historyScreen);
    }),
  );
  yield* section(
    "a reloaded filtered History starts at its first matching page",
    Effect.gen(function* () {
      // A lab's History over 30 days has explicit From/To dates and 12 matching requests, so a
      // reload or the same dates applied again read the identical range from its first page.
      yield* page(() => owner.goto(`${app}?view=app`).then(() => heading.waitFor()));
      yield* page(() => screen.getByRole("tab", { name: "30 days", exact: true }).click());
      yield* until(
        Effect.sync(() => input(-1)),
        (asked) => Date.parse(asked.to) - Date.parse(asked.from) > 28 * 86_400_000,
        "the 30-day range was not read",
      );
      yield* page(() => summaryUpdating.waitFor({ state: "hidden" }));
      yield* page(() => owner.goto(labHistory()));
      yield* page(historyLoaded);
      const rows = historyScreen
        .getByRole("region", { name: "Request history", exact: true })
        .locator("tbody tr");
      const showing = (count, label) =>
        Effect.gen(function* () {
          yield* until(
            page(() => rows.count()),
            (n) => n === count,
            `expected ${count} rows`,
          );
          yield* page(() => historyScreen.getByText(label, { exact: true }).waitFor());
        });
      const next = () =>
        page(() => historyScreen.getByRole("button", { name: "Next", exact: true }).click());
      yield* showing(5, "Page 1");
      yield* next();
      yield* showing(2, "Page 2");
      checks.push("the second matching page holds the last 2 of 12 matches");
      yield* page(() =>
        historyScreen.getByRole("button", { name: "Reload", exact: true }).first().click(),
      );
      yield* showing(5, "Page 1");
      checks.push("a reload starts the filtered list again at its first page");
      yield* next();
      yield* showing(2, "Page 2");
      yield* page(() => historyScreen.getByRole("button", { name: "Apply", exact: true }).click());
      yield* showing(5, "Page 1");
      checks.push("applying the same dates starts at the first page too");
      yield* shoot("history-reloaded", historyScreen);
    }),
  );
  yield* section(
    "a fresh phone-width load fits, in both fonts",
    Effect.gen(function* () {
      // The widest header a pool can show: "Since Sep" in Range on a phone, "Model" in By.
      yield* page(() => owner.setViewportSize({ width: 390, height: 844 }));
      yield* page(() => owner.goto(`${app}?view=app`).then(() => heading.waitFor()));
      yield* page(() => screen.getByRole("tab", { name: "Since Sep", exact: true }).waitFor());
      yield* page(() => summaryUpdating.waitFor({ state: "hidden" }));
      yield* page(() => settled(screen));
      fits("a fresh 390 load has no horizontal scroll", yield* page(() => overflowAt(screen)));
      fits(
        "a fresh 390 load has no horizontal scroll with a fallback font",
        yield* page(() => fallbackOverflowAt(screen)),
      );
      // In the default font the range list fits its own row with room for the 15px classic
      // scrollbar desktop Chrome draws; only a wider font may scroll it. Its stretched segments
      // fill the box, so the natural width is read with the list at max-content.
      const range = yield* page(() =>
        screen.getByRole("tablist", { name: "Range", exact: true }).evaluate((list) => {
          const box = list.clientWidth;
          const width = list.style.width;
          list.style.width = "max-content";
          const natural = Math.ceil(list.getBoundingClientRect().width);
          list.style.width = width;
          return natural - (box - 15);
        }),
      );
      checked(
        range <= 0
          ? "the range list fits its row at 390 beside a classic scrollbar"
          : `the range list fits its row at 390 beside a classic scrollbar: ${range}px over`,
        range <= 0,
        true,
      );
      yield* page(() => owner.setViewportSize({ width: 1280, height: 900 }));
    }),
  );
  yield* section(
    "a shared-pool member controls their own range",
    Effect.gen(function* () {
      const accessPath = `${h.appPath(pool.id)}/access`;
      const access = yield* h.request("GET", accessPath);
      yield* h.request("PATCH", accessPath, {
        revision: access.revision,
        audience: { kind: "everyone" },
      });
      const memberIdentity = yield* h.requestAs("member", "GET", "/api/auth/get-session");
      const memberHash = createHash("sha256").update(memberIdentity.user.id).digest("hex");
      const memberContext = yield* Effect.acquireRelease(
        Effect.promise(() => browser.newContext({ viewport: { width: 390, height: 844 } })),
        (value) => Effect.promise(() => value.close()),
      );
      const memberCookies = Redacted.value(yield* h.actors.member.cookies);
      yield* page(() => memberContext.addCookies([...memberCookies]));
      const member = yield* page(() => memberContext.newPage());
      const memberScreen = member.frameLocator(screenFrame);
      const refusals = [];
      member.on("response", (response) => {
        if (new URL(response.url()).pathname === "/_executor/api/pool-usage/summary")
          refusals.push(response.status());
      });
      yield* page(() => member.goto(app));
      yield* page(() =>
        memberScreen.getByRole("heading", { name: "Your usage", exact: true }).waitFor(),
      );
      yield* page(() =>
        memberScreen
          .getByText(
            "Your requests through this pool in the last 90 days. Nobody else's show here.",
          )
          .waitFor(),
      );
      checked(
        "a member cannot choose Since",
        yield* page(() => memberScreen.getByRole("tab", { name: "Since", exact: true }).count()),
        0,
      );
      for (const days of [30, 90, 7]) {
        const previous = calls("personal-overview").length;
        yield* page(() =>
          Promise.all([
            member.waitForResponse(
              (response) =>
                new URL(response.url()).pathname ===
                  "/_executor/api/pool-usage/personal-overview" && response.status() === 200,
            ),
            memberScreen.getByRole("tab", { name: `${days} days`, exact: true }).click(),
          ]),
        );
        yield* page(() =>
          memberScreen
            .getByText(
              `Your requests through this pool in the last ${days} days. Nobody else's show here.`,
            )
            .waitFor(),
        );
        const answer = calls("personal-overview").at(-1)?.payload?.input;
        checked(
          `member ${days}-day control makes one personal read`,
          calls("personal-overview").length - previous,
          1,
        );
        checked(
          `member ${days}-day read carries the caller and matching span`,
          {
            person: answer?.person,
            days: answer?.days,
            span:
              (Date.parse(
                new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich" }).format(
                  new Date(answer.to),
                ),
              ) -
                Date.parse(
                  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich" }).format(
                    new Date(answer.from),
                  ),
                )) /
                86_400_000 +
              1,
          },
          { person: memberHash, days, span: days },
        );
      }
      checked("every member summary is refused by the real host", refusals, [403, 403, 403, 403]);
      checked(
        "the member cannot see the manager's overview",
        yield* page(() =>
          memberScreen
            .getByRole("heading", { name: "How much are we using?", exact: true })
            .count(),
        ),
        0,
      );
      for (const scheme of ["light", "dark"]) {
        yield* page(() => member.emulateMedia({ colorScheme: scheme }));
        yield* page(() => settled(memberScreen));
        checked(
          `member range has no phone overflow in ${scheme}`,
          yield* page(() =>
            memberScreen
              .locator("body")
              .evaluate(
                () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
              ),
          ),
          true,
        );
        yield* page(() =>
          memberScreen
            .locator("body")
            .screenshot({ path: join(directory, `after-member-390-${scheme}.png`) }),
        );
      }
    }),
  );
  checked("no screen ever read the legacy overview", calls("overview").length, 0);
  diagnostics.requests = usage.requests.slice(before);
  if (phase === "red") return { phase, reds, checks, diagnostics };
  // The host-to-pool half of the inventory, with the pool view's own refresh cadence.
  const views = usage.log.filter((entry) => entry.route === "GET /pool/v1/pool").map((e) => e.at);
  return {
    checks,
    phase,
    syntheticOnly: true,
    nativeView: diagnostics.nativeView,
    nativeBinding: diagnostics.nativeBinding,
    calls: usage.calls.map((call) => ({
      route: call.route,
      by: call.payload?.input?.by ?? call.payload?.by ?? null,
    })),
    capacityAsks,
    summaryReads,
    capacityLayout: {
      desktop: diagnostics.desktopCapacity,
      phone: [diagnostics["grok-390-light"], diagnostics["grok-390-dark"]],
    },
    initialRequests: loaded,
    poolLog: usage.log.map((entry) => ({ at: entry.at - started, route: entry.route })),
    poolViewIntervals: views.slice(1).map((at, index) => at - views[index]),
    browserRequests,
    runtimeDirectory: h.runtimeDirectory,
  };
});

try {
  const report = await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(runtime)));
  await writeFile(join(directory, "report.json"), JSON.stringify(report, null, 2) + "\n", {
    mode: 0o600,
  });
  console.log(JSON.stringify({ checks: checks.length, directory }));
} catch (error) {
  await writeFile(
    join(directory, "failure.json"),
    JSON.stringify({ phase, checks, reds, message: String(error), diagnostics }, null, 2) + "\n",
    { mode: 0o600 },
  );
  console.error("Pool overview summary reads:", JSON.stringify(diagnostics.summaryReads ?? []));
  throw error;
}
