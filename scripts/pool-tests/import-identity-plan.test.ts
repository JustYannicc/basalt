import assert from "node:assert/strict";
import { test } from "node:test";
import { historyInsertFixture, insertPools } from "./history-insert-fixture.ts";
import { homeMetadataFixture } from "./history-fixture.ts";
import { resolveImportIdentity } from "../../src/pool/model-history/import-identity.ts";

type PlanNode = Record<string, unknown> & { Plans?: PlanNode[] };
const nodes = (plan: PlanNode): PlanNode[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

// #1837: the ids are char(64). Compared as text, Postgres casts the column, so neither the primary
// key nor partition pruning applies and every page of a local import scans every partition.
test("a local import page's identity lookup reads only the primary key of the partitions its ids hash to", async () => {
  await historyInsertFixture(async ({ a, rows, insert }) => {
    await homeMetadataFixture(a);
    const records = await rows([insertPools[0]!, insertPools[0]!]);
    await insert(a, records);
    await a.query(
      "RESET ROLE; LOAD 'auto_explain'; SET auto_explain.log_nested_statements=on; SET auto_explain.log_format=json; SET client_min_messages=log; SET ROLE basalt_pool_owner",
    );
    const plans: { text: string; plan: PlanNode }[] = [];
    a.on("notice", (notice) => {
      if (!notice.message?.includes('"Query Text"')) return;
      const logged = JSON.parse(notice.message.slice(notice.message.indexOf("{")));
      plans.push({ text: logged["Query Text"], plan: logged.Plan });
    });
    // With sequential scans priced out, only a lookup the key can serve leaves them.
    await a.query(
      "RESET ROLE; SET enable_seqscan=off; SET auto_explain.log_min_duration=0; SET ROLE basalt_pool_owner",
    );
    let resolved;
    try {
      resolved = await resolveImportIdentity(a, records, true, ["1", "2"]);
    } finally {
      await a.query(
        "RESET ROLE; RESET enable_seqscan; SET auto_explain.log_min_duration=-1; SET ROLE basalt_pool_owner",
      );
    }
    assert.deepEqual(
      resolved.map((row) => row.id),
      records.map((row) => row.id),
    );
    const lookup = plans.filter(({ text }) => text.includes("FROM basalt_model_requests WHERE"));
    assert.equal(lookup.length, 1);
    const scans = nodes(lookup[0]!.plan).filter((node) =>
      String(node["Relation Name"] ?? "").startsWith("basalt_model_requests"),
    );
    const partitions = new Set(
      (
        await a.query(
          "SELECT tableoid::regclass::text AS name FROM basalt_model_requests WHERE id = ANY($1::char(64)[])",
          [records.map((row) => row.id)],
        )
      ).rows.map((row: { name: string }) => row.name.replace(/^.*\./u, "")),
    );
    assert.deepEqual(
      new Set(scans.map((node) => String(node["Relation Name"]))),
      partitions,
      "the lookup must scan only the partitions its ids hash to",
    );
    for (const node of scans) assert.notEqual(node["Node Type"], "Seq Scan", JSON.stringify(node));
  });
});
