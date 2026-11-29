import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { allowanceEntry } from "./data.ts";
import { PlanAllowances } from "./registry.ts";
import { capacityWeight } from "../capacity/weights.ts";

class Memory {
  values = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return structuredClone(this.values.get(key)) as T | undefined;
  }
  async put(key: string, value: unknown) {
    this.values.set(key, structuredClone(value));
  }
}
const now = Date.parse("2026-11-13T12:00:00Z");
const row = (multiple: number) => ({
  id: "codex-chatgpt-pro-500",
  tool: "codex",
  label: "ChatGPT Pro 500",
  multiple: {
    x: multiple,
    base: "ChatGPT Plus",
    basis: "reported",
    floor: "",
    source: "Dated vendor staff statement",
  },
  windows: [
    ["5-hour", "None"],
    ["Weekly", "Yes"],
  ],
  weekly: "yes",
  mechanics: "Weekly",
  checked: "2026-11-12",
  status_class: "warn",
  source: "https://example.test/vendor-source",
});

test("scheduled refresh uses the maintained value and preserves its source check date", async () => {
  let clock = now,
    multiple = 37,
    requests = 0;
  const fetcher = async (input: RequestInfo | URL) => {
    requests++;
    return String(input).includes("planyield")
      ? Response.json({ as_of: "2026-11-13", license: "CC BY 4.0", options: [row(multiple)] })
      : new Response(null, { status: 503 });
  };
  const registry = new PlanAllowances(new Memory(), {
    fetch: fetcher,
    now: () => clock,
    seed: { entries: [] },
  });
  await registry.refresh();
  const first = capacityWeight("codex", "promax", 604_800, {
    catalog: await registry.read(),
    now: clock,
  });
  assert.equal(first.multiplier, 37);
  assert.equal(first.allowance?.checkedAt, Date.parse("2026-11-12T00:00:00Z"));
  const calls = requests;
  await registry.refresh();
  assert.equal(requests, calls, "one claimed refresh per cadence");
  clock += 86_400_000;
  multiple = 43;
  await registry.refresh();
  assert.equal(
    capacityWeight("codex", "promax", 604_800, { catalog: await registry.read(), now: clock })
      .multiplier,
    43,
  );
});

test("a changed source revokes its previous value instead of renewing a seed", async () => {
  let clock = now,
    changed = false;
  const registry = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: { entries: [] },
    fetch: async (input) =>
      String(input).includes("planyield")
        ? changed
          ? Response.json({ renamed: [] })
          : Response.json({ as_of: "2026-11-13", license: "CC BY 4.0", options: [row(37)] })
        : new Response(null, { status: 503 }),
  });
  await registry.refresh();
  clock += 86_400_000;
  changed = true;
  await registry.refresh();
  const value = capacityWeight("codex", "promax", 604_800, {
    catalog: await registry.read(),
    now: clock,
  });
  assert.equal(value.known, false);
  assert.equal(value.multiplier, 1);
  assert.match(value.unit.id, /promax/);
  assert.equal(value.allowance?.checkedAt, Date.parse("2026-11-12T00:00:00Z"));
});

test("network failure does not renew source age and an expired value is kept, read as expired", async () => {
  let clock = now,
    failed = false;
  const registry = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: { entries: [] },
    fetch: async (input) =>
      !failed && String(input).includes("planyield")
        ? Response.json({ as_of: "2026-11-13", license: "CC BY 4.0", options: [row(37)] })
        : new Response(null, { status: 503 }),
  });
  await registry.refresh();
  clock += 86_400_000;
  failed = true;
  await registry.refresh();
  assert.equal(
    capacityWeight("codex", "promax", 604_800, { catalog: await registry.read(), now: clock })
      .multiplier,
    37,
  );
  clock += 14 * 86_400_000;
  const expired = capacityWeight("codex", "promax", 604_800, {
    catalog: await registry.read(),
    now: clock,
  });
  assert.equal(expired.known, true);
  assert.equal(expired.multiplier, 37);
  assert.equal(expired.allowance?.expiresAt, Date.parse("2026-11-12T00:00:00Z") + 14 * 86_400_000);
  assert.ok(expired.allowance!.expiresAt! <= clock);
});

test("an expired vendor statement cannot contradict a freshly checked dataset", async () => {
  const bodies: Record<string, string> = JSON.parse(
    readFileSync(new URL("./fixtures/vendor-sources.json", import.meta.url), "utf8"),
  );
  let clock = now;
  const registry = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: { entries: [] },
    fetch: async (input) => {
      const url = String(input);
      if (url.includes("planyield"))
        return Response.json({
          as_of: new Date(clock).toISOString().slice(0, 10),
          license: "CC BY 4.0",
          options: [{ ...row(50), checked: new Date(clock).toISOString().slice(0, 10) }],
        });
      if (url.includes("subscription.rs")) return new Response(bodies["openai-client"]);
      if (url.includes("fxtwitter")) return new Response(bodies["openai-statement"]);
      return new Response(null, { status: 503 });
    },
  });
  await registry.refresh();
  assert.equal(
    capacityWeight("codex", "promax", 604_800, { catalog: await registry.read(), now: clock })
      .multiplier,
    50,
  );
  clock += 15 * 86_400_000;
  await registry.refresh();
  const value = capacityWeight("codex", "promax", 604_800, {
    catalog: await registry.read(),
    now: clock,
  });
  assert.equal(value.multiplier, 50);
  assert.equal(value.allowance?.kind, "dataset");
});

test("rejected source rows do not contradict fresh fallback before their original expiry", async () => {
  const bodies: Record<string, string> = JSON.parse(
    readFileSync(new URL("./fixtures/vendor-sources.json", import.meta.url), "utf8"),
  );
  for (const change of ["dataset", "vendor", "conflict"]) {
    let clock = now;
    let changed = false;
    const registry = new PlanAllowances(new Memory(), {
      now: () => clock,
      seed: { entries: [] },
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("planyield"))
          return Response.json({
            as_of: "2026-11-13",
            license: "CC BY 4.0",
            options: [
              {
                ...row(changed && change === "conflict" ? 43 : 50),
                ...(changed && change === "dataset" ? { status_class: "stale" } : {}),
              },
            ],
          });
        if (url.includes("subscription.rs")) return new Response(bodies["openai-client"]);
        if (url.includes("fxtwitter"))
          return new Response(changed && change === "vendor" ? "{}" : bodies["openai-statement"]);
        return new Response(null, { status: 503 });
      },
    });
    await registry.refresh();
    clock += 86_400_000;
    changed = true;
    await registry.refresh();
    const value = capacityWeight("codex", "promax", 604_800, {
      catalog: await registry.read(),
      now: clock,
    });
    if (change === "conflict") {
      assert.equal(value.known, false, "actual current disagreement stays unknown");
    } else {
      assert.equal(value.multiplier, 50, change);
      assert.equal(value.allowance?.kind, change === "dataset" ? "vendor" : "dataset");
    }
  }
});

test("plans whose last usable row expires within a week are named once per day", async () => {
  let clock = Date.parse("2026-11-20T06:00:00Z");
  const row = (
    plan: string,
    expiresAt: number,
    verification: "verified" | "unknown" = "verified",
  ) => ({
    vendor: "anthropic",
    plan,
    windowSeconds: 604_800,
    full: verification === "unknown" ? null : 5,
    unit: { id: "claude-pro-equivalent", label: "Pro-eq" },
    kind: "vendor" as const,
    verification,
    sources: ["https://example.test/allowances.json"],
    checkedAt: expiresAt - 14 * 86_400_000,
    fetchedAt: expiresAt - 14 * 86_400_000,
    expiresAt,
    revision: plan,
  });
  const registry = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: {
      entries: [
        row("max_20x", Date.parse("2026-11-27T00:00:00Z")),
        row("max_5x", Date.parse("2026-11-27T00:00:00Z")),
        row("max_5x", Date.parse("2026-12-04T00:00:00Z")),
        row("ultra", Date.parse("2026-11-22T00:00:00Z"), "unknown"),
      ],
    },
  });
  const reports: string[][] = [];
  let delivered = false;
  const report = async (rows: readonly { plan: string }[]) => {
    reports.push(rows.map((row) => row.plan));
    return { delivered };
  };
  await registry.reportExpiring(report);
  delivered = true;
  await registry.reportExpiring(report);
  clock += 12 * 3_600_000;
  await registry.reportExpiring(report);
  clock += 12 * 3_600_000;
  await registry.reportExpiring(report);
  // A failed delivery waits out its retry, then counts the day; a delivered one waits a day.
  assert.deepEqual(reports, [["max_20x"], ["max_20x"], ["max_20x"]]);
});

const day = 86_400_000;
const vendorBodies = (): Record<string, string> =>
  JSON.parse(readFileSync(new URL("./fixtures/vendor-sources.json", import.meta.url), "utf8"));
/** The vendor statement as published at `at`. */
const statementAt = (bodies: Record<string, string>, at: number) => {
  const statement = JSON.parse(bodies["openai-statement"]!);
  statement.tweet.created_at = new Date(at).toUTCString();
  return JSON.stringify(statement);
};
const promax = async (registry: PlanAllowances, at: number) =>
  capacityWeight("codex", "promax", 604_800, { catalog: await registry.read(), now: at });

test("a source that still states a row only past its age keeps the last value, read as expired", async () => {
  let clock = now;
  const registry = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: { entries: [] },
    fetch: async (input) =>
      String(input).includes("planyield")
        ? Response.json({ as_of: "2026-11-13", license: "CC BY 4.0", options: [row(37)] })
        : new Response(null, { status: 503 }),
  });
  await registry.refresh();
  // Every later fetch succeeds and still dates the row 2026-11-12.
  for (const days of [13, 14, 20, 40]) {
    clock = now + days * day;
    await registry.refresh();
    const value = await promax(registry, clock);
    assert.equal(value.known, true, `day ${days}`);
    assert.equal(value.multiplier, 37, `day ${days}`);
    assert.equal(value.allowance?.kind, "dataset");
    if (days >= 14) {
      assert.ok(value.allowance!.expiresAt! <= clock, `day ${days} reads as expired`);
      assert.match(value.allowance!.detail!, /source expired/u);
    }
  }
});

test("a row the source withdrew is revoked, live or past its age", async () => {
  for (const days of [1, 20]) {
    let clock = now,
      withdrawn = false;
    const registry = new PlanAllowances(new Memory(), {
      now: () => clock,
      seed: { entries: [] },
      fetch: async (input) =>
        String(input).includes("planyield")
          ? Response.json({
              as_of: "2026-11-13",
              license: "CC BY 4.0",
              options: withdrawn ? [] : [row(37)],
            })
          : new Response(null, { status: 503 }),
    });
    await registry.refresh();
    clock = now + days * day;
    withdrawn = true;
    await registry.refresh();
    const value = await promax(registry, clock);
    assert.equal(value.known, false, `withdrawn on day ${days}`);
    assert.equal(value.source, "unknown-plan");
  }
});

test("a future-dated or malformed row is refused and revoked, as before", async () => {
  for (const checked of ["2027-01-01", "soon"]) {
    let clock = now,
      changed = false;
    const registry = new PlanAllowances(new Memory(), {
      now: () => clock,
      seed: { entries: [] },
      fetch: async (input) =>
        String(input).includes("planyield")
          ? Response.json({
              as_of: "2026-11-13",
              license: "CC BY 4.0",
              options: [changed ? { ...row(37), checked } : row(37)],
            })
          : new Response(null, { status: 503 }),
    });
    await registry.refresh();
    clock = now + 20 * day;
    changed = true;
    await registry.refresh();
    assert.equal((await promax(registry, clock)).known, false, checked);
  }
});

test("a value kept past its age never outranks a fresher row from another source", async () => {
  const bodies = vendorBodies();
  let clock = now;
  const registry = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: { entries: [] },
    fetch: async (input) => {
      const url = String(input);
      if (url.includes("planyield"))
        return Response.json({ as_of: "2026-11-13", license: "CC BY 4.0", options: [row(37)] });
      if (url.includes("subscription.rs")) return new Response(bodies["openai-client"]);
      // Dated the day before each fetch: always fresh.
      if (url.includes("fxtwitter")) return new Response(statementAt(bodies, clock - day));
      return new Response(null, { status: 503 });
    },
  });
  await registry.refresh();
  clock = now + 20 * day;
  await registry.refresh();
  const value = await promax(registry, clock);
  // The dataset's 37 is kept but expired; the vendor's live 50 decides, whatever the source ranks.
  assert.equal(value.known, true);
  assert.equal(value.multiplier, 50);
  assert.equal(value.allowance?.kind, "vendor");
  assert.ok(value.allowance!.expiresAt! > clock);
});

test("an outdated vendor statement keeps its last value, read as expired, instead of revoking it", async () => {
  const bodies = vendorBodies();
  let clock = now;
  const registry = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: { entries: [] },
    fetch: async (input) => {
      const url = String(input);
      if (url.includes("subscription.rs")) return new Response(bodies["openai-client"]);
      if (url.includes("fxtwitter")) return new Response(bodies["openai-statement"]);
      return new Response(null, { status: 503 });
    },
  });
  await registry.refresh();
  assert.equal((await promax(registry, clock)).multiplier, 50);
  // The same statement, fetched successfully, now older than the trust window.
  clock = now + 20 * day;
  await registry.refresh();
  const value = await promax(registry, clock);
  assert.equal(value.known, true);
  assert.equal(value.multiplier, 50);
  assert.equal(value.allowance?.kind, "vendor");
  assert.match(value.allowance!.detail!, /source expired/u);
  // A statement that stops saying it is still a change, and revokes.
  const changed = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: { entries: [] },
    fetch: async (input) => {
      const url = String(input);
      if (url.includes("subscription.rs")) return new Response(bodies["openai-client"]);
      if (url.includes("fxtwitter"))
        return new Response(clock === now ? bodies["openai-statement"] : "{}");
      return new Response(null, { status: 503 });
    },
  });
  clock = now;
  await changed.refresh();
  clock = now + 20 * day;
  await changed.refresh();
  assert.equal((await promax(changed, clock)).known, false);
});

/** A dataset that always answers with `options`, dated `as_of`. */
const dataset =
  (options: () => unknown[], asOf: () => string = () => "2026-11-13"): typeof fetch =>
  async (input) =>
    String(input).includes("planyield")
      ? Response.json({ as_of: asOf(), license: "CC BY 4.0", options: options() })
      : new Response(null, { status: 503 });

test("a row the dataset itself marks stale is kept as its last value, read as expired", async () => {
  let clock = now,
    stale = false;
  const registry = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: { entries: [] },
    fetch: dataset(
      () => [stale ? { ...row(37), status_class: "stale" } : row(37)],
      () => new Date(clock).toISOString().slice(0, 10),
    ),
  });
  await registry.refresh();
  clock = now + 2 * day;
  stale = true;
  await registry.refresh();
  const value = await promax(registry, clock);
  assert.equal(value.known, true);
  assert.equal(value.multiplier, 37);
  // Within its own 14 days, yet no longer vouched for: expired as of the dataset's date.
  assert.ok(value.allowance!.expiresAt! <= clock);
});

test("a row first seen already past its age, or changed without a new date, is not kept", async () => {
  // First seen 20 days after its check: never live here.
  let clock = now + 20 * day;
  const fresh = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: { entries: [] },
    fetch: dataset(() => [row(37)]),
  });
  await fresh.refresh();
  assert.equal((await promax(fresh, clock)).known, false, "first seen aged");
  // Live at 37, later restated as 43 under the same old date.
  clock = now;
  let multiple = 37;
  const changed = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: { entries: [] },
    fetch: dataset(() => [row(multiple)]),
  });
  await changed.refresh();
  clock = now + 20 * day;
  multiple = 43;
  await changed.refresh();
  assert.equal((await promax(changed, clock)).known, false, "changed without a new date");
});

test("a kept, expired plan is named once more after its expiry, not every day for ever", async () => {
  let clock = now;
  const registry = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: { entries: [] },
    fetch: dataset(() => [row(37)]),
  });
  const named: string[] = [];
  const report = async (rows: readonly { plan: string; windowSeconds: number }[]) => {
    named.push(
      ...rows
        .filter((entry) => entry.plan === "promax" && entry.windowSeconds === 604_800)
        .map(() => new Date(clock).toISOString().slice(0, 10)),
    );
    return { delivered: true };
  };
  // The row is checked 2026-11-12 and expires 2026-11-26.
  for (const date of ["2026-11-18", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-30"]) {
    clock = Date.parse(`${date}T12:00:00Z`);
    await registry.refresh();
    await registry.reportExpiring(report);
  }
  assert.deepEqual(named, ["2026-11-25", "2026-11-26"]);
  assert.equal((await promax(registry, clock)).multiplier, 37, "still kept after the last name");
});

test("one answer that does not parse revokes a kept value only until the source states it again", async () => {
  let clock = now,
    broken = false;
  const registry = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: { entries: [] },
    fetch: async (input) =>
      String(input).includes("planyield")
        ? broken
          ? new Response("<html>challenge</html>", { status: 200 })
          : Response.json({ as_of: "2026-11-13", license: "CC BY 4.0", options: [row(37)] })
        : new Response(null, { status: 503 }),
  });
  await registry.refresh();
  clock = now + 20 * day;
  await registry.refresh();
  assert.equal((await promax(registry, clock)).multiplier, 37, "kept past its age");
  clock += day;
  broken = true;
  await registry.refresh();
  assert.equal((await promax(registry, clock)).known, false, "a changed answer still revokes");
  clock += day;
  broken = false;
  await registry.refresh();
  const value = await promax(registry, clock);
  assert.equal(value.known, true, "the same aged value, stated again, is kept again");
  assert.equal(value.multiplier, 37);
});

test("a pool with no stored rows keeps an aged row its seed already held", async () => {
  const clock = now + 20 * day;
  const seeded = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: {
      entries: [
        allowanceEntry({
          vendor: "openai",
          plan: "promax",
          windowSeconds: 604_800,
          full: 37,
          unit: { id: "chatgpt-plus-equivalent", label: "Plus-eq" },
          kind: "dataset",
          verification: "reported",
          sources: ["https://planyield.dev/data/calculator.json"],
          sourceId: "dataset",
          checkedAt: Date.parse("2026-11-12T00:00:00Z"),
          fetchedAt: now,
        }),
      ],
    },
    fetch: dataset(() => [row(37)]),
  });
  await seeded.refresh();
  assert.equal((await promax(seeded, clock)).multiplier, 37);
});

const stateKey = "pool-plan-allowances-v1";
/** The shipped seed's dataset row for promax, as a fresh pool carries it. */
const seededPromax = (revision?: string) => ({
  entries: [
    {
      ...allowanceEntry({
        vendor: "openai",
        plan: "promax",
        windowSeconds: 604_800,
        full: 37,
        unit: { id: "chatgpt-plus-equivalent", label: "Plus-eq" },
        kind: "dataset",
        verification: "reported",
        sources: ["https://planyield.dev/data/calculator.json"],
        sourceId: "dataset",
        checkedAt: Date.parse("2026-11-12T00:00:00Z"),
        fetchedAt: now,
      }),
      ...(revision ? { revision } : {}),
    },
  ],
});
/** A dataset answer per call: "good" states row(37), "bad" is a page that is not the dataset, "refused" a 503. */
const answers =
  (next: () => "good" | "bad" | "refused" | "withdrawn"): typeof fetch =>
  async (input) => {
    if (!String(input).includes("planyield")) return new Response(null, { status: 503 });
    const answer = next();
    if (answer === "refused") return new Response(null, { status: 503 });
    if (answer === "bad") return new Response("<html>challenge</html>", { status: 200 });
    return Response.json({
      as_of: "2026-11-13",
      license: "CC BY 4.0",
      options: answer === "withdrawn" ? [] : [row(37)],
    });
  };

test("a fresh pool keeps an aged value its seed held, whatever its first answer was", async () => {
  for (const first of ["bad", "refused"] as const) {
    let clock = now + 20 * day,
      answer: "good" | "bad" | "refused" = first;
    const registry = new PlanAllowances(new Memory(), {
      now: () => clock,
      seed: seededPromax(),
      fetch: answers(() => answer),
    });
    await registry.refresh();
    clock += day;
    answer = "good";
    await registry.refresh();
    const value = await promax(registry, clock);
    assert.equal(value.known, true, `first answer ${first}`);
    assert.equal(value.multiplier, 37, `first answer ${first}`);
  }
});

test("a value stated again after one bad answer keeps the revision it had", async () => {
  let clock = now,
    answer: "good" | "bad" = "good";
  const registry = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: seededPromax("seed-promax-weekly"),
    fetch: answers(() => answer),
  });
  await registry.refresh();
  assert.equal((await promax(registry, clock)).revision, "seed-promax-weekly");
  clock += day;
  answer = "bad";
  await registry.refresh();
  clock += day;
  answer = "good";
  await registry.refresh();
  assert.equal((await promax(registry, clock)).revision, "seed-promax-weekly");
});

test("the held value lasts through a refused fetch, and only until a good answer states otherwise", async () => {
  // Good, bad, refused, then good again past its age: still the value it held.
  let clock = now;
  const kept: ("good" | "bad" | "refused")[] = ["good", "bad", "refused", "good"];
  const through = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: { entries: [] },
    fetch: answers(() => kept.shift()!),
  });
  for (const at of [0, 20, 21, 22]) {
    clock = now + at * day;
    await through.refresh();
  }
  assert.equal((await promax(through, clock)).multiplier, 37, "kept through a refused fetch");
  // A good answer that withdraws the row replaces what is held: re-added with its old date, it is not kept.
  const steps: ("good" | "withdrawn")[] = ["good", "withdrawn", "good"];
  const withdrawn = new PlanAllowances(new Memory(), {
    now: () => clock,
    seed: { entries: [] },
    fetch: answers(() => steps.shift()!),
  });
  for (const at of [0, 20, 21]) {
    clock = now + at * day;
    await withdrawn.refresh();
  }
  assert.equal((await promax(withdrawn, clock)).known, false, "re-added after a withdrawal");
});

test("state stored before rows were remembered keeps live rows as held, and never revoked ones", async () => {
  for (const stored of ["live", "revoked"] as const) {
    let clock = now;
    const memory = new Memory();
    // Live: stored after one good answer. Revoked: after a good answer, then one that does not parse.
    const steps: ("good" | "bad")[] = ["good", "bad", "good"];
    const registry = new PlanAllowances(memory, {
      now: () => clock,
      seed: { entries: [] },
      fetch: answers(() => steps.shift()!),
    });
    await registry.refresh();
    if (stored === "revoked") {
      clock = now + day;
      await registry.refresh();
    }
    // As the code before this one stored it: no held list.
    const state = (await memory.get<{ sources: Record<string, { held?: unknown }> }>(stateKey))!;
    for (const source of Object.values(state.sources)) delete source.held;
    await memory.put(stateKey, state);
    for (const at of stored === "live" ? [20, 21] : [20]) {
      clock = now + at * day;
      await registry.refresh();
    }
    assert.equal((await promax(registry, clock)).known, stored === "live", `stored ${stored}`);
    // The unlimited 5-hour row too: a revoked one keeps unlimited and no size, so only its
    // verification tells it apart, and it must not come back as held.
    const session = (await registry.read()).entries.find(
      (entry) =>
        entry.sourceId === "dataset" && entry.plan === "promax" && entry.windowSeconds === 18_000,
    );
    assert.equal(
      session?.verification,
      stored === "live" ? "reported" : "unknown",
      `5-hour, stored ${stored}`,
    );
  }
});
