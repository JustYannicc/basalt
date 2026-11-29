import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appSections,
  appTabStrip,
  selectedSection,
} from "../../.upstream/packages/ui/src/implementation/dashboard/app-tabs.ts";

const views = (sections: readonly { readonly view: string }[]) =>
  sections.map((section) => section.view);
const everySelection = [undefined, ...appSections.map((section) => section.view)] as const;

test("an app without a screen keeps every host tab in the strip, in order, with no More menu", () => {
  for (const selected of everySelection)
    assert.deepEqual(
      appTabStrip(false, selected),
      {
        tabs: appSections.filter((section) => section.view !== "app"),
        more: [],
      },
      String(selected),
    );
});

test("an app with a screen shows the approved strip and moves the other tabs into More", () => {
  const strip = appTabStrip(true, "app");
  // The layout places the app's declared pages, such as History, right after App.
  assert.deepEqual(views(strip.tabs), ["app", "accounts", "tools", "workflows", "settings"]);
  assert.deepEqual(views(strip.more), ["skills", "schedules", "webhooks", "source", "versions"]);
});

test("a screen app's generic Overview tab shows only while Overview is open", () => {
  for (const selected of everySelection) {
    const strip = appTabStrip(true, selected);
    assert.equal(views(strip.tabs).includes("overview"), selected === "overview", String(selected));
    assert.equal(views(strip.more).includes("overview"), false, String(selected));
  }
  assert.deepEqual(views(appTabStrip(true, "overview").tabs), [
    "app",
    "overview",
    "accounts",
    "tools",
    "workflows",
    "settings",
  ]);
});

test("every tab stays reachable in the strip or in More, and nothing appears twice", () => {
  for (const screen of [true, false])
    for (const selected of everySelection) {
      const strip = appTabStrip(screen, selected);
      const shown = [...views(strip.tabs), ...views(strip.more)];
      assert.equal(new Set(shown).size, shown.length, `${screen} ${selected}`);
      for (const section of appSections) {
        // App exists only for an app with a screen; that screen stands in for a closed Overview.
        const hidden =
          (section.view === "app" && !screen) ||
          (section.view === "overview" && screen && selected !== "overview");
        assert.equal(
          shown.includes(section.view),
          !hidden,
          `${screen} ${selected} ${section.view}`,
        );
      }
    }
});

test("the selected tab follows the view, with Source history under Source and pages under none", () => {
  assert.equal(selectedSection("versions", undefined), "versions");
  assert.equal(selectedSection("history", undefined), "source");
  assert.equal(selectedSection("app", undefined), "app");
  assert.equal(selectedSection("app", "history"), undefined);
  assert.equal(selectedSection(undefined, undefined), undefined);
  // A tab in More is the one the menu's trigger names.
  assert.deepEqual(
    appTabStrip(true, selectedSection("history", undefined)).more.find(
      (section) => section.view === "source",
    ),
    { view: "source", label: "Source" },
  );
});
