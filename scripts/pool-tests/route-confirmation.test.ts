/**
 * The held-member confirmation (#1380): once route rules are served, a direct sign-in whose start
 * said hasRules:false is never held, by a late membership turn or a failed resolve, singly or in
 * bursts, and neither is a ruleless mirror. Every hold that does happen is released.
 *
 * Real: the pinned Home and node of POOL_TEST_IMAGE, Home's own OAuth sign-in against a vendor
 * stand-in (direct_vendor_standin.py), and the pool's PoolControl (the Worker's sign-in entry, with
 * its queue), RouteAssignments and HomeMembership. Played here: the host (it sends hasRules:false on every direct start, as cut 1's
 * does), the tools service's resolver, and the queue's pressure. A routing pass is held open while
 * membership steps arrive, so their turns are late by construction, never by timing; a failure
 * window makes every resolve fail. Resolver latency is drawn from a seeded generator (logged), cold
 * after an idle gap and warm otherwise; no outcome depends on it.
 *
 * Named gaps, what this does not prove:
 * - Production's timing: the Durable Object's event loop and alarms, Home's config writes at
 *   production's credential count (about 5 s each, #2314), and the resolver's latency on Cloudflare.
 *   The turn deadline is shortened here (queueWaitMs); the code path is the production one.
 * - That the real host sends hasRules:false on every direct start: that rests on the host's own
 *   start-hint tests.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { poolDatabase } from "../../src/pool/database-settings.ts";
import { HomeClient } from "../../src/pool/control.ts";
import { HomeMembership } from "../../src/pool/home-membership.ts";
import {
  accountMirrorPath,
  accountMirrorPrefix,
  handleAccountKeyMirror,
} from "../../src/pool/account-key-mirror.ts";
import { PoolControl } from "../../src/pool/attribution.ts";
import {
  accountAcquisitionPath,
  accountAcquisitionPrefix,
} from "../../src/pool/account-acquisition-contract.ts";
import { RouteAssignments } from "../../src/pool/route-assignments.ts";
import { homeReferences } from "../../src/pool/home-references.ts";
import { signEnvelope } from "../../src/pool/token.ts";
import { managedMigrationUrl } from "./managed-postgres.ts";
import { docker, memory, rows, throwawayVendorCertificates, until } from "./route-rig.ts";

const adminUrl = process.env.POOL_TEST_ADMIN_URL;
if (!adminUrl || !["localhost", "127.0.0.1"].includes(new URL(adminUrl).hostname)) {
  throw new Error("POOL_TEST_ADMIN_URL must point to an isolated local test Postgres cluster");
}
const image = process.env.POOL_TEST_IMAGE ?? "basalt-1409-pool:test";
const standin = fileURLToPath(
  new URL("../../containers/pool/route_standin_test.py", import.meta.url),
);
const vendorStandin = fileURLToPath(new URL("./direct_vendor_standin.py", import.meta.url));
const managementKey = "fixture-management-key";
const signingKey = "6c".repeat(32);
const organization = "example-organization";
/** A small fixed number of pools, enough to exercise the per-pool loop; not production's count. */
const pools = 4;
const seed = 1380;
const queueWaitMs = 200;
const reference = (n: number) => `12345678-abcd-4000-8000-${String(n).padStart(12, "0")}`;

/** A small seeded generator (mulberry32), so a failing run can be replayed. */
function random(state: number) {
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("after rules are served, ruleless sign-ins and mirrors are never held, and every hold is released", async (t) => {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  const network = `basalt-route-confirm-${process.pid}`;
  const containers: string[] = [];
  let vendorCertificates: string | undefined;
  const lines: { at: number; tag: string; body: Record<string, unknown> }[] = [];
  const passthrough = console.error.bind(console);
  t.mock.method(console, "error", (...args: unknown[]) => {
    const [tag, body] = args;
    if (typeof tag === "string" && tag.startsWith("POOL_") && typeof body === "string") {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(body) as Record<string, unknown>;
      } catch {}
      lines.push({ at: Date.now(), tag, body: parsed });
      passthrough(new Date().toISOString(), tag, body);
    } else passthrough(...args);
  });
  try {
    vendorCertificates = throwawayVendorCertificates();
    const migrationUrl = await managedMigrationUrl(admin, adminUrl!);
    await admin.query("CREATE ROLE pool_route_confirm LOGIN PASSWORD 'fixture-only'");
    const provision = spawnSync(process.execPath, ["scripts/ensure-pool-database.ts"], {
      env: {
        ...process.env,
        POOL_DATABASE_ADMIN_URL: migrationUrl,
        POOL_DATABASE_RUNTIME_ROLE: "pool_route_confirm",
      },
      encoding: "utf8",
    });
    assert.equal(provision.status, 0, provision.stderr);
    const databaseUrl = new URL(adminUrl!);
    databaseUrl.hostname = "host.docker.internal";
    databaseUrl.username = "pool_route_confirm";
    databaseUrl.password = "fixture-only";
    databaseUrl.pathname = `/${poolDatabase.name}`;
    databaseUrl.searchParams.set("options", `-c role=${poolDatabase.owner}`);

    docker(["network", "create", network]);
    const vendor = docker([
      "run",
      "--detach",
      "--name",
      `${network}-vendor`,
      "--network",
      network,
      "--user",
      "0:0",
      "--entrypoint",
      "python3",
      "--volume",
      `${standin}:/standin/route_standin_test.py:ro`,
      "--volume",
      `${vendorStandin}:/standin/direct_vendor_standin.py:ro`,
      "--volume",
      `${vendorCertificates}:/vendor:ro`,
      "--publish",
      "127.0.0.1::9090",
      image,
      "-I",
      "/standin/direct_vendor_standin.py",
      "/vendor",
    ]);
    containers.push(vendor);
    await until(async () =>
      docker(["logs", vendor]).includes("DIRECT_VENDOR_READY") ? true : undefined,
    );
    const vendorAddress = docker([
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
      vendor,
    ]);
    const vendorControl = `http://${docker(["port", vendor, "9090"])}`;
    const pool = docker([
      "run",
      "--detach",
      "--name",
      `${network}-pool`,
      "--network",
      network,
      "--dns",
      vendorAddress,
      "--add-host",
      "host.docker.internal:host-gateway",
      "--memory",
      "512m",
      "--publish",
      "127.0.0.1::8318",
      "--publish",
      "127.0.0.1::8327",
      "--env",
      `POOL_DATABASE_URL=${databaseUrl}`,
      "--env",
      `POOL_MANAGEMENT_KEY=${managementKey}`,
      "--env",
      "POOL_MANAGEMENT_ALLOW_REMOTE=true",
      // Test-only, as in the route rig: the throwaway CA, which vouches only for the vendor's host.
      "--volume",
      `${vendorCertificates}/ca.pem:/etc/ssl/certs/ca-certificates.crt:ro`,
      image,
    ]);
    containers.push(pool);
    const origin = (port: number) => `http://${docker(["port", pool, String(port)])}`;
    await until(async () =>
      (
        await fetch(`${origin(8318)}/ready`, {
          headers: { Authorization: `Bearer ${managementKey}` },
        })
      ).ok
        ? true
        : undefined,
    );
    const home = new HomeClient((path, init) =>
      fetch(`${origin(8327)}${path}`, {
        ...init,
        headers: {
          ...Object.fromEntries(new Headers(init?.headers)),
          "X-Management-Key": managementKey,
        },
      }),
    );

    // The tools service: rules are served, and none apply to these owners.
    const draw = random(seed);
    const resolves: { at: number; ms: number; cold: boolean; failed: boolean }[] = [];
    let lastResolve = 0;
    let failing = false;
    let holding: { entered: () => void; open: Promise<void> } | undefined;
    const routes = new RouteAssignments(
      memory(),
      {
        resolve: async (_scope, references) => {
          const at = Date.now();
          const cold = at - lastResolve > 30_000;
          lastResolve = at;
          const pass = holding;
          if (pass) {
            pass.entered();
            await pass.open;
          }
          // The resolver's own time, after any pass this call was held in.
          const begun = Date.now();
          const latency = cold ? 200 + draw() * 600 : 5 + draw() * 45;
          await new Promise((resolve) => setTimeout(resolve, latency));
          const failed = failing;
          resolves.push({ at, ms: Date.now() - begun, cold, failed });
          if (failed) throw new Error("synthetic resolve outage");
          return {
            served: true,
            revision: 1,
            resolutions: new Map(references.map((item) => [item, { routeId: null, owner: null }])),
          };
        },
      },
      home,
      () => Date.now(),
      queueWaitMs,
    );
    const scopes = Array.from({ length: pools }, (_, n) => ({
      organization,
      pool: `confirm-pool-${n + 1}`,
    }));
    const members = new Map(scopes.map((scope) => [scope.pool, [] as string[]]));
    const step = async (pool: number, added: readonly string[]) => {
      const scope = scopes[pool]!;
      const next = [...new Set([...members.get(scope.pool)!, ...added])];
      await routes.prepare(scope, next, AbortSignal.timeout(60_000));
      await new HomeMembership(home).reconcile(scope.pool, next);
      members.set(scope.pool, next);
    };
    // A routing pass held open: every membership step `work` sends meanwhile has a late turn.
    const duringPass = async (work: () => Promise<unknown>) => {
      let open = () => {};
      let entered = () => {};
      const inside = new Promise<void>((resolve) => {
        entered = resolve;
      });
      holding = {
        entered: () => entered(),
        open: new Promise<void>((resolve) => {
          open = resolve;
        }),
      };
      const pass = routes.refresh(AbortSignal.timeout(60_000));
      await inside;
      holding = undefined;
      try {
        await work();
      } finally {
        open();
        await pass.catch(() => {});
        await routes.serial(async () => {});
      }
    };
    const duringOutage = async (work: () => Promise<unknown>) => {
      failing = true;
      try {
        await work();
      } finally {
        failing = false;
      }
    };

    const retained = new Map<string, unknown>();
    // The Worker's own entry for sign-ins (worker.ts routes the acquisition path to
    // control.acquire): its queue serializes every acquisition, as in production.
    const control = new PoolControl(
      {
        get: async <T>(key: string) => structuredClone(retained.get(key)) as T | undefined,
        put: async (key: string, value: unknown) => void retained.set(key, structuredClone(value)),
        getAlarm: async () => null,
        setAlarm: async () => {},
      },
      {
        signingKey,
        home: (path, init) =>
          fetch(`${origin(8327)}${path}`, {
            ...init,
            headers: {
              ...Object.fromEntries(new Headers(init?.headers)),
              "X-Management-Key": managementKey,
            },
          }),
        signInRoutes: {
          beginSignIn: (session, entry) => routes.beginSignIn(session, entry),
          settleSignIn: (session, references) => routes.settleSignIn(session, references),
          settleRuleless: (references) => routes.settleRuleless(references),
          servingImage: async () => "confirm-image",
        },
      },
    );
    let operation = 0;
    const acquire = async (action: string, op: number, input: Record<string, unknown> = {}) => {
      const at = Date.now();
      const envelope = await signEnvelope(signingKey, accountAcquisitionPrefix, {
        owner: "organization:confirm",
        provider: "claude",
        operation: `connect:confirm:${op}`,
        action,
        at,
        expiresAt: at + 20_000,
        ...input,
      });
      const response = await control.acquire(
        new Request(`https://pool.example${accountAcquisitionPath}`, {
          method: "POST",
          body: JSON.stringify({ envelope }),
        }),
      );
      return (await response.json()) as Record<string, unknown>;
    };
    const credentialIds = async () =>
      new Set(rows((await home.data("/credentials")).files).flatMap((row) => String(row.id ?? [])));
    /** One direct sign-in to its end; `beforeSettle` runs after Home saved it, before the pool knows. */
    const signIn = async (
      account: string,
      routing: Record<string, unknown>,
      beforeSettle?: (saved: string[]) => Promise<void>,
    ) => {
      const op = ++operation;
      const before = beforeSettle ? await credentialIds() : undefined;
      const started = await acquire("start", op, routing);
      assert.equal(typeof started.session, "string", JSON.stringify(started));
      const authorization = new URL(String(started.url));
      const redirect = authorization.searchParams.get("redirect_uri")!;
      const state = authorization.searchParams.get("state")!;
      await acquire("submit", op, {
        session: started.session,
        value: `${redirect}?code=${account}&state=${encodeURIComponent(state)}`,
      });
      if (beforeSettle) {
        const saved = await until(async () => {
          const added = [...(await credentialIds())].filter((id) => !before!.has(id));
          return added.length ? added : undefined;
        });
        await beforeSettle(saved);
      }
      let last: Record<string, unknown> | undefined;
      const finished = await until(async () => {
        last = await acquire("status", op, { session: started.session });
        return last.state === "failed" || last.state === "connected" ? last : undefined;
      }, 90_000).catch(async (error: unknown) => {
        // What a stuck sign-in saw: its last answer, the vendor's records and Home's own lines.
        const logs = spawnSync("docker", ["logs", "--tail", "80", pool], { encoding: "utf8" });
        console.log(
          "ROUTE_CONFIRMATION_SIGN_IN_STUCK",
          JSON.stringify({ account, last, vendor: await (await fetch(vendorControl)).json() }),
        );
        console.log(logs.stdout + logs.stderr);
        throw error;
      });
      assert.equal(finished.state, "connected", JSON.stringify(finished));
      return homeReferences(String(finished.ref));
    };
    const ruleless = { hasRules: false };
    const mirror = async (item: string, n: number) => {
      const at = Date.now();
      const envelope = await signEnvelope(signingKey, accountMirrorPrefix, {
        at,
        expiresAt: at + 20_000,
        reference: item,
        action: "upsert",
        credential: {
          type: "config",
          family: "codex",
          token: `mirror-key-${n}`,
          group: { "base-url": "https://api.openai.com/v1" },
        },
        hasRules: false,
      });
      const response = await handleAccountKeyMirror(
        new Request(`https://pool.example${accountMirrorPath}`, {
          method: "POST",
          body: JSON.stringify({ envelope }),
        }),
        { home, signingKey, routes },
      );
      assert.equal(response.status, 200, await response.clone().text());
    };

    // Rules are served from here on, for every pool.
    for (const scope of scopes) await routes.prepare(scope, [], AbortSignal.timeout(60_000));
    await routes.refresh(AbortSignal.timeout(60_000));

    const hinted: string[] = [];
    const accounts: string[] = [];
    // 30 single sign-ins, a third each in an open routing pass, a resolve outage, or neither,
    // shuffled by the seed: their offset against the routing passes.
    const conditions = Array.from({ length: 30 }, (_, n) => n % 3);
    for (let n = conditions.length - 1; n > 0; n--) {
      const k = Math.floor(draw() * (n + 1));
      [conditions[n], conditions[k]] = [conditions[k]!, conditions[n]!];
    }
    for (const [n, condition] of conditions.entries()) {
      const account = `single-${n}`;
      const saved = await signIn(account, ruleless);
      accounts.push(account);
      hinted.push(...saved);
      const join = () => step(n % pools, saved);
      if (condition === 0) await duringPass(join);
      else if (condition === 1) await duringOutage(join);
      else await join();
    }
    // Two bursts of five, as a team onboarding: they sign in together, then join together.
    for (const [b, around] of [duringPass, duringOutage].entries()) {
      const burst = await Promise.all(
        Array.from({ length: 5 }, (_, n) => signIn(`burst-${b}-${n}`, ruleless)),
      );
      hinted.push(...burst.flat());
      await around(() => Promise.all(burst.map((saved, n) => step((b + n) % pools, saved))));
    }
    // Five re-sign-ins of accounts already in pools.
    const earlier = new Set(hinted);
    const again: string[] = [];
    for (const account of accounts.slice(0, 5)) {
      const saved = await signIn(account, ruleless);
      again.push(...saved);
      hinted.push(...saved);
      await duringPass(() => step(0, saved));
    }
    // The control: ruleless mirrors, joining in open passes and in an outage.
    const mirrored = Array.from({ length: 6 }, (_, n) => reference(100 + n));
    for (const [n, item] of mirrored.entries()) {
      await mirror(item, n);
      await (n % 2 ? duringOutage : duringPass)(() => step(n % pools, [item]));
    }
    const holdsSince = (before: number) =>
      lines.slice(before).filter((line) => line.tag === "POOL_ROUTE_MEMBER_HELD").length;
    // Proof the run can see a hold: a sign-in without the host's word, in an open pass, is held.
    const beforeUnhinted = lines.length;
    const unhinted = await signIn("unhinted", {});
    await duringPass(() => step(1, unhinted));
    const unhintedHeld = holdsSince(beforeUnhinted);
    // And that the outage bites: one without the host's word joining in it is held until a later
    // step decides it. A hinted member is decided without asking, so an outage can't touch it.
    const beforeOutage = lines.length;
    const outaged = await signIn("unhinted-outage", {});
    await duringOutage(() => step(3, outaged));
    const outageHeld = holdsSince(beforeOutage);
    await step(3, []);
    // The ordering the host can't produce: Home saved it, and its step reaches the queue before
    // the pool's settle carries the hint. Its late turn holds it until a pass places it direct.
    const beforeEarly = lines.length;
    const early = await signIn("early-step", ruleless, (saved) => duringPass(() => step(2, saved)));
    const earlyHeld = holdsSince(beforeEarly);
    await routes.serial(async () => {});

    // Every member serves direct: nothing is left on the refusing route.
    const files = rows((await home.data("/credentials")).files);
    const proxyOf = (id: string) => {
      const file = files.find((row) => row.id === id);
      const proxy = file?.proxy_url ?? file?.["proxy-url"];
      return typeof proxy === "string" ? proxy : "";
    };
    for (const id of [...hinted, ...unhinted, ...outaged, ...early])
      assert.equal(proxyOf(id), "", id);

    const held = lines.filter((line) => line.tag === "POOL_ROUTE_MEMBER_HELD");
    const released = lines.filter((line) => line.tag === "POOL_ROUTE_MEMBER_RELEASED");
    const ms = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b);
      const at = (q: number) => sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] ?? null;
      return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? null };
    };
    console.log(
      "ROUTE_CONFIRMATION",
      JSON.stringify({
        seed,
        pools,
        queueWaitMs,
        signIns: {
          hinted: hinted.length,
          reSignInsKeepingTheirId: again.filter((id) => earlier.has(id)).length,
        },
        mirrors: mirrored.length,
        held: held.map((line) => line.body.reason),
        released: released.map((line) => line.body),
        unhintedHeld,
        outageHeld,
        earlyHeld,
        resolve: {
          cold: ms(resolves.filter((r) => r.cold).map((r) => r.ms)),
          warm: ms(resolves.filter((r) => !r.cold).map((r) => r.ms)),
          failed: resolves.filter((r) => r.failed).length,
        },
        vendor: ((await (await fetch(vendorControl)).json()) as { vendor: { grant: string }[] })
          .vendor.length,
      }),
    );
    // The pass: the only holds are the two controls without the host's word and the early-step
    // ordering, each released; no hinted sign-in and no mirror is ever held.
    assert.equal(unhintedHeld, 1, "the control sign-in without the host's word was not held");
    assert.equal(outageHeld, 1, "the outage control was not held: the outage never bit");
    assert.equal(earlyHeld, 1, "the early step was not held before its settle");
    assert.ok(
      resolves.some((r) => r.failed),
      "no resolve failed during the outages",
    );
    assert.deepEqual(
      held.map((line) => line.body.reason),
      ["late_turn", "resolve_failed", "late_turn"],
    );
    assert.equal(released.length, held.length, JSON.stringify(released));
  } finally {
    for (const id of containers.reverse()) spawnSync("docker", ["rm", "--force", id]);
    spawnSync("docker", ["network", "rm", network]);
    if (vendorCertificates) rmSync(vendorCertificates, { recursive: true, force: true });
    await admin.query(`DROP DATABASE IF EXISTS ${poolDatabase.name} WITH (FORCE)`);
    await admin.query(`DROP ROLE IF EXISTS ${poolDatabase.owner}`);
    await admin.query("DROP ROLE IF EXISTS pool_route_confirm");
    await admin.end();
  }
});
