import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

// Run with the prepared Basalt checkout. Firecrawl is never called: fetch answers with a trimmed
// copy of Firecrawl's OpenAPI document. `--print-kinds` prints the kinds instead of checking them.
const root = process.argv[2];
assert.ok(root, "Pass the prepared Basalt checkout as the first argument");
const print = process.argv[3] === "--print-kinds";
const source = JSON.parse(await readFile(join(root, "src/catalog/firecrawl.json"), "utf8"));
const document = await readFile(join(root, "src/catalog/tests/firecrawl-openapi.json"), "utf8");
const framework = join(root, ".upstream/packages/apps/src");
const load = (path) => import(pathToFileURL(path).href);
const directory = await mkdtemp(join(tmpdir(), "firecrawl-runtime-"));
const publicExports = {
  "apps/openapi": "openapi.ts",
  "apps/operations/approval": "approval.ts",
};
const rewriteImports = (content) => {
  for (const [name, file] of Object.entries(publicExports))
    content = content.replaceAll(
      JSON.stringify(name),
      JSON.stringify(pathToFileURL(join(framework, file)).href),
    );
  return content;
};
try {
  for (const file of source.files) {
    const target = join(directory, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(
      target,
      file.path.endsWith(".ts") ? rewriteImports(file.content) : file.content,
    );
  }
  const fetch = async (input) => {
    assert.equal(String(input), "https://docs.firecrawl.dev/api-reference/v2-openapi.json");
    return new Response(document, { headers: { "content-type": "application/json" } });
  };
  // The kinds the live router gives every generated tool, from the carried options alone.
  const { options } = await load(join(directory, "openapi.ts"));
  const { openapiToolNames } = await load(join(framework, "implementation/openapi-source.ts"));
  const { tools } = await openapiToolNames({ ...options, fetch });
  const kinds = Object.fromEntries(tools.map((tool) => [tool.operationId, tool.kind]));
  if (print) console.log(JSON.stringify(kinds, null, 2));
  else {
    const pinned = JSON.parse(
      await readFile(join(root, "src/catalog/tests/firecrawl-kinds.json"), "utf8"),
    );
    assert.deepEqual(kinds, pinned, "every Firecrawl operation keeps its pinned kind");
    // Every reclassification names an operation the document still declares as POST.
    const declared = JSON.parse(document);
    const methods = Object.fromEntries(
      Object.values(declared.paths).flatMap((item) =>
        Object.entries(item)
          .filter(([method]) => method !== "servers")
          .map(([method, operation]) => [operation.operationId, method]),
      ),
    );
    for (const operationId of Object.keys(options.kinds))
      assert.equal(methods[operationId], "post", `${operationId} is a declared POST`);
    // The shipped approval policy: every mutation asks, reads don't, and a scrape or search asks
    // only when its options can act on a site or persist state.
    const { approvalFor } = await load(join(directory, "approvals.ts"));
    const decide = async (tool, toolInput) => {
      const approval = approvalFor({ kind: tool.kind }, tool.name);
      return approval === undefined ? "no policy" : await approval({ toolInput });
    };
    for (const tool of tools) {
      const decision = await decide(tool, { body: {} });
      if (tool.kind === "mutation") assert.equal(decision, "user-approval", tool.name);
      else if (["scrapeAndExtractFromUrl", "searchAndScrape"].includes(tool.operationId))
        assert.equal(decision, "approved", tool.name);
      else assert.equal(decision, "no policy", tool.name);
    }
    const byId = Object.fromEntries(tools.map((tool) => [tool.operationId, tool]));
    const reads = [
      { dismissCookies: false, dismissPopups: false },
      { formats: [{ type: "images", enrich: ["dimensions", "classification"] }] },
      { url: "https://example.com", formats: ["markdown", { type: "json" }] },
      { url: "https://example.com", headers: { cookie: "synthetic" }, lockdown: false },
      {
        url: "https://example.com",
        actions: [{ type: "wait", milliseconds: 500 }, { type: "scroll" }, { type: "screenshot" }],
      },
      { url: "https://example.com", profile: { name: "reader", saveChanges: false } },
    ];
    const actsOrPersists = [
      { dismissCookies: true },
      { dismissPopups: true },
      { url: "https://example.com", actions: [{ type: "click", selector: "#submit" }] },
      { url: "https://example.com", actions: [{ type: "write", text: "synthetic" }] },
      { url: "https://example.com", actions: [{ type: "executeJavascript", script: "1" }] },
      { url: "https://example.com", formats: [{ type: "changeTracking" }] },
      { url: "https://example.com", formats: ["changeTracking"] },
      { url: "https://example.com", profile: { name: "signed-in" } },
      { alexandria: [{ provider: "synthetic" }] },
    ];
    for (const options of reads) {
      assert.equal(await decide(byId.scrapeAndExtractFromUrl, { body: options }), "approved");
      const search = { body: { query: "synthetic", scrapeOptions: options } };
      assert.equal(await decide(byId.searchAndScrape, search), "approved");
    }
    for (const options of actsOrPersists) {
      const scrape = await decide(byId.scrapeAndExtractFromUrl, { body: options });
      assert.equal(scrape, "user-approval", JSON.stringify(options));
      const search = { body: { query: "synthetic", scrapeOptions: options } };
      assert.equal(
        await decide(byId.searchAndScrape, search),
        "user-approval",
        JSON.stringify(options),
      );
    }
    // A stale schema or a direct caller cannot turn a read into temporary image hosting.
    for (const extra of [{}, { dismissCookies: true }]) {
      const options = {
        ...extra,
        formats: ["markdown", { type: "images", enrich: ["dimensions", "file"] }],
      };
      assert.equal(await decide(byId.scrapeAndExtractFromUrl, { body: options }), "denied");
      const search = { body: { query: "synthetic", scrapeOptions: options } };
      assert.equal(await decide(byId.searchAndScrape, search), "denied");
    }
    // Compile the shared format union through the actual loader. A batch mutation still has
    // the original choice, but the two read schemas offer only the metadata enrichments.
    const { readSchemaCache } = await load(join(directory, "read-schema.ts"));
    const { liveOpenapiRouter } = await load(join(framework, "implementation/openapi-source.ts"));
    const { toPromise } = await load(join(framework, "implementation/authoring.ts"));
    const { nativeRouter } = await load(join(framework, "implementation/router.ts"));
    const definition = JSON.parse(document);
    const enrich = {
      type: "array",
      items: { type: "string", enum: ["dimensions", "classification", "file"] },
    };
    definition.components.schemas = {
      Formats: {
        type: "array",
        items: {
          oneOf: [{ type: "string" }, { type: "object", properties: { enrich } }],
        },
      },
      ScrapeOptions: {
        type: "object",
        properties: { formats: { $ref: "#/components/schemas/Formats" } },
      },
    };
    const ref = { allOf: [{ $ref: "#/components/schemas/ScrapeOptions" }] };
    for (const path of ["/scrape", "/search", "/batch/scrape"]) {
      const media = definition.paths[path].post.requestBody.content["application/json"];
      media.schema =
        path === "/search" ? { type: "object", properties: { scrapeOptions: ref } } : ref;
    }
    const parts = new Map();
    const cache = {
      get: async ({ load }) =>
        load({
          cache,
          signal: new AbortController().signal,
          fetch: async (url) => {
            assert.equal(String(url), options.source.url);
            return Response.json(definition);
          },
        }),
      read: async (key) => parts.get(JSON.stringify(key)),
      readMany: async (keys) => keys.map((key) => parts.get(JSON.stringify(key))),
      write: async (entries) => {
        for (const { key, value } of entries) parts.set(JSON.stringify(key), value);
      },
    };
    const router = nativeRouter(
      liveOpenapiRouter({
        ...options,
        cache: readSchemaCache(cache),
        account: { id: "fixture", method: "apiKey", fields: { token: "fixture" } },
      }),
    );
    const listing = await toPromise(router.list)();
    for (const id of ["scrapeAndExtractFromUrl", "searchAndScrape", "scrapeAndExtractFromUrls"]) {
      const { inputSchema } = listing.find((entry) => entry.name === byId[id].name);
      const schema = JSON.stringify(inputSchema);
      assert.match(schema, /"dimensions"/);
      assert.match(schema, /"classification"/);
      assert.equal(schema.includes('"file"'), id === "scrapeAndExtractFromUrls", id);
    }
    // Kinds are keyed by operationId and colliding tool names get longer, so a copy of a reviewed
    // read on another path is a query named scraping.scrapeAndExtractFromUrlExecute. Nobody
    // reviewed it, so it asks like a mutation even for a plain request; the reviewed scrape keeps
    // its name and its input guard.
    const copied = JSON.parse(document);
    copied.paths["/scrape/execute"] = { post: copied.paths["/scrape"].post };
    const { tools: withCopy } = await openapiToolNames({
      ...options,
      source: { document: copied },
    });
    const at = (path) => withCopy.find((tool) => tool.path === path);
    const plain = { body: { url: "https://example.com" } };
    assert.equal(at("/scrape/execute").name, "scraping.scrapeAndExtractFromUrlExecute");
    assert.equal(await decide(at("/scrape/execute"), plain), "user-approval");
    assert.equal(at("/scrape").name, "scraping.scrapeAndExtractFromUrl");
    assert.equal(await decide(at("/scrape"), plain), "approved");
    console.log("Firecrawl generated operation kinds and approvals PASS");
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
