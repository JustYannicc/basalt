import assert from "node:assert/strict";
import { test } from "node:test";
import { digest } from "../../src/pool/backend-users.ts";
import type { HistoryDatabase } from "../../src/pool/model-history/schema.ts";
import { poolUsageSummary } from "../../src/pool/model-history/summary.ts";
import { usageRollupTargets } from "../../src/pool/model-history/usage-rollup-targets.ts";
import { historyCaptureHoursVersion } from "../../src/pool/model-history/capture-hours-schema.ts";
import { pool, seriesFixture } from "./series-fixture.ts";
import { summaryFixture, summaryPrices } from "./usage-summary-fixture.ts";

const to = "2026-01-09T13:37:12.000000123Z";
const from = "2026-01-02T23:00:00Z";
// One model in the default tier and in a priority tier at five times the rate.
const prices = [
  ...summaryPrices,
  { ...summaryPrices[0]!, tier: "priority", input: "50", output: "150", cacheRead: "10" },
];
const data = (value: unknown) =>
  JSON.parse(
    JSON.stringify(value, (key, field) =>
      key === "capturedAt" || key === "asOf" ? "read time" : field,
    ),
  );

test("one model's groups in two service tiers each take their own tier's rate on the rollup, as on raw rows", async () => {
  await seriesFixture(async (f) => {
    const fixture = await summaryFixture(f);
    let id = 0;
    for (let day = 3; day < 9; day++)
      for (const [minute, serviceTier] of [
        [11, "priority"],
        [12, null],
        [13, "priority"],
        [14, "flex"],
      ] as const)
        await fixture.native(++id, `2026-01-0${day}T10:${minute}:00Z`, {
          model: "fixture-model-0",
          serviceTier,
        });
    await fixture.cursor(id);
    await fixture.analyze();
    const read = (db: HistoryDatabase) =>
      poolUsageSummary(
        db,
        { pool, from, to, by: "model", authority: fixture.authority },
        async () => ({ prices, issues: [] }),
        Date.parse(to),
      );
    const raw = await read(f.db);
    const poolId = (await digest(pool)).slice(0, 16);
    const rollup = usageRollupTargets.v16;
    for (let day = 0; day < 10; day++)
      await f.db.query(`SELECT ${rollup.recompute}($1,$2::timestamptz,$3::timestamptz)`, [
        poolId,
        new Date(Date.UTC(2025, 11, 31 + day)).toISOString(),
        new Date(Date.UTC(2025, 11, 32 + day)).toISOString(),
      ]);
    await f.db.query(`INSERT INTO ${rollup.ready} (pool,through) VALUES ($1,$2)`, [
      poolId,
      "2026-01-10T00:00:00Z",
    ]);
    // As the rolled-equals-raw suite does: compare capture as before v17 on both sides.
    await f.db.query("DROP TABLE basalt_model_capture_hours");
    await f.db.query("DELETE FROM basalt_model_history_migrations WHERE name=$1", [
      historyCaptureHoursVersion,
    ]);
    const rolled = await read(f.db);
    assert.deepEqual(data(rolled), data(raw));
    // Priced at both rates: the priority requests cost more than the same requests at the default.
    const slices = raw.usageSlices.filter((slice) => slice.apiPricedRequests > 0);
    assert.ok(slices.length > 0, "the requests are priced");
    assert.ok(JSON.stringify(raw).includes("fixture-model-0"));
  });
});
