import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { methodLabels } from "../../.upstream/packages/ui/src/implementation/dashboard/method-labels.ts";
import { handleCatalog } from "./worker.ts";
import { onServedFramework } from "./framework.ts";
import { tailscaleSource } from "./tailscale.ts";

const entry = (id: string, name: string, auth: unknown[]) => ({
  id,
  package: `@executor.sh/${id}`,
  name,
  description: "Fixture service.",
  auth,
  icons: [],
  source: `apps/${id}.json`,
});

interface ServedEntry {
  id: string;
  connectionGuidance?: {
    requirement: string;
    method: string;
    methodLabel?: string;
    oauthClient: { link: { url: string }; steps: string[] };
  }[];
  oauthDeferrals?: { method: string; message: string }[];
}

const served = async () => {
  const response = await handleCatalog(
    new Request("https://catalog.example.test/catalog/index.json"),
    async () =>
      Response.json({
        version: 1,
        apps: [
          entry("tailscale", "Tailscale", [
            { method: "apiKey", kind: "secrets", label: "API access token" },
            { method: "oauth", kind: "oauth2" },
          ]),
          entry("21risk", "21RISK", [{ method: "oauth", kind: "oauth2" }]),
        ],
      }),
  );
  const feed = (await response.json()) as { apps: ServedEntry[] };
  return (id: string) => feed.apps.find((app) => app.id === id)!;
};

test("Tailscale's OAuth client is named, explained and linked to where its values are created", async () => {
  const tailscale = (await served())("tailscale");
  const guide = tailscale.connectionGuidance?.[0];
  assert.ok(guide);
  assert.equal(guide.requirement, "tailscale");
  assert.equal(guide.method, "oauth");
  assert.equal(guide.methodLabel, "OAuth client");
  assert.deepEqual(tailscale.oauthDeferrals, [
    {
      method: "oauth",
      message:
        "Tailscale has no sign-in for outside apps, so you connect with an OAuth client created in your own tailnet.",
    },
  ]);
  const link = new URL(guide.oauthClient.link.url);
  assert.equal(link.host, "console.tailscale.com");
  assert.equal(link.pathname, "/admin/settings/trust-credentials");
  assert.ok(
    guide.oauthClient.steps.some(
      (step) =>
        step.includes("all scope with Write") &&
        step.includes("full read and write access") &&
        step.includes("Narrower scopes work for narrower use"),
    ),
  );
  assert.ok(guide.oauthClient.steps.some((step) => step.includes("client ID and secret")));

  const methods = [
    ["oauth", { type: "oauth2" }],
    ["apiKey", { type: "secrets", label: "API access token" }],
  ] as const;
  const named = (method: string) =>
    tailscale.connectionGuidance?.find((entry) => entry.method === method)?.methodLabel;
  assert.deepEqual(
    [...methodLabels("Tailscale", methods, named)],
    [
      ["oauth", "OAuth client"],
      ["apiKey", "API access token"],
    ],
  );
  assert.equal(methodLabels("Tailscale", methods).get("oauth"), "Sign in with Tailscale");
});

test("a service still waiting on a sign-in app keeps the generic sentence and method name", async () => {
  const risk = (await served())("21risk");
  assert.equal(risk.connectionGuidance, undefined);
  assert.deepEqual(risk.oauthDeferrals, [
    {
      method: "oauth",
      message:
        "Signalbox has not verified one-click sign-in for 21RISK yet. You can connect with your own OAuth app.",
    },
  ]);
  assert.equal(
    methodLabels("21RISK", [["oauth", { type: "oauth2" }]], () => undefined).get("oauth"),
    "Sign in with 21RISK",
  );
});

test("joining the tailnet is a second Tailscale connection from catalog data alone", async () => {
  const tailscale = (await served())("tailscale") as unknown as {
    auth: unknown[];
    requirementTools?: Record<string, string>;
    oauthDeferrals?: { method: string }[];
    connectionGuidance?: {
      requirement: string;
      method: string;
      signIn?: { description: string; note?: string };
    }[];
  };
  assert.deepEqual(tailscale.auth, [
    { method: "apiKey", kind: "secrets", label: "API access token" },
    { method: "oauth", kind: "oauth2" },
    { method: "device", kind: "interactive", label: "Device sign-in" },
  ]);
  assert.deepEqual(Object.keys(tailscale.requirementTools ?? {}), ["tailscale", "tailnet"]);
  const device = tailscale.connectionGuidance?.find((guide) => guide.method === "device");
  assert.equal(device?.requirement, "tailnet");
  assert.equal(
    device?.signIn?.description,
    "Join your tailnet as one device so Signalbox can send traffic through your exit nodes.",
  );
  assert.match(device?.signIn?.note ?? "", /Nothing joins your tailnet until you approve it/u);
  // The OAuth client guide stays first and unchanged.
  assert.equal(tailscale.connectionGuidance?.[0]?.method, "oauth");
  // A device sign-in is not an OAuth method, so nothing defers it.
  assert.ok(!tailscale.oauthDeferrals?.some((deferral) => deferral.method === "device"));
});

test("the carried Tailscale package keeps the API providers and adds a host-run device provider", async () => {
  const bytes = (extension: string) =>
    readFileSync(new URL(`./tailscale.${extension}`, import.meta.url));
  const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");
  const provenance = JSON.parse(bytes("provenance.json").toString());
  assert.equal(digest(bytes("published.json")), provenance.publishedSha256);
  assert.equal(digest(bytes("json")), provenance.carriedSha256);
  assert.equal(digest(bytes("patch")), provenance.patchSha256);
  const original = JSON.parse(bytes("published.json").toString());
  const file = (source: { files: { path: string; content: string }[] }, path: string) =>
    source.files.find((entry) => entry.path === path)!.content;
  const provider = (content: string) =>
    content.slice(content.indexOf("const tailscale ="), content.indexOf("\n});\n") + 4);
  assert.equal(provider(file(tailscaleSource, "index.ts")), provider(file(original, "index.ts")));
  for (const path of ["openapi.ts", "icon.ts"])
    assert.equal(file(tailscaleSource, path), file(original, path));
  const index = file(tailscaleSource, "index.ts");
  assert.ok(
    index.includes(
      'const tailnet = defineProvider({\n  name: "Tailnet device",\n  auth: { device: interactive({ label: "Device sign-in", acquisition: "host" }) },\n});',
    ),
  );
  // The device has no tools and no connect handlers: the host runs it.
  assert.ok(!index.includes("connect:"));
  assert.ok(index.includes("user?.accounts.tailscale ?? []"));
  assert.ok(!index.includes("user?.accounts.tailnet"));
  const response = await handleCatalog(
    new Request("https://catalog.example.test/catalog/apps/tailscale.json"),
    async () => {
      throw new Error("Publisher unavailable");
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(
    await response.json(),
    JSON.parse(onServedFramework(JSON.stringify(tailscaleSource))),
  );
});
