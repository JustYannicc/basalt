import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { test } from "node:test";
import { setTimeout } from "node:timers";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Atom as AtomType, AtomRegistry as RegistryType } from "effect/reactivity";

// The real change-protected reads, a real atom registry, React's own server render and hydration,
// and a real DOM. The page's requests are answered by the DOM's own fetch interceptor.
const signalPath = fileURLToPath(
  new URL("../../.upstream/apps/hosted/web/src/contracts/change-signal.ts", import.meta.url),
);

// The dashboard reads Vite's build flags when its modules load; this is the browser build.
const hooks = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.startsWith("file:") || !url.endsWith(".ts") || loaded.source === undefined)
      return loaded;
    const source =
      typeof loaded.source === "string" ? loaded.source : new TextDecoder().decode(loaded.source);
    return source.includes("import.meta.env")
      ? { ...loaded, source: source.replaceAll(/import\.meta\.env\.(?:SSR|DEV)\b/g, "false") }
      : loaded;
  },
});
const require = createRequire(signalPath);

const { GlobalRegistrator } = await import(require.resolve("@happy-dom/global-registrator"));
// The change feed never answers here: each request gets a body that never ends, so every value on
// screen is the document's.
interface PageRequest {
  readonly window: {
    readonly Response: typeof Response;
    readonly ReadableStream: typeof ReadableStream;
  };
}
GlobalRegistrator.register({
  url: "https://dashboard.invalid/",
  settings: {
    errorCapture: "disabled",
    fetch: {
      interceptor: {
        beforeAsyncRequest: async ({ window: page }: PageRequest) =>
          new page.Response(new page.ReadableStream({ start: () => {} }), { status: 200 }),
      },
    },
  },
});
// Registered for the whole file: the change feed closes its stream a moment after its last read
// ends, and that close touches the page.

/**
 * Lets the old end of hydration pass: without idle callbacks, as here, it came 250 ms after the
 * root's first effect. A later timer always fires after it, so this is an order, not a race.
 */
const pastIdleFallback = () => new Promise<void>((resolve) => setTimeout(resolve, 300));

const { Atom, AtomRegistry, AsyncResult, Hydration } = await import(
  require.resolve("effect/reactivity")
);
const { Schema } = await import(require.resolve("effect"));
/** The parts of React this file uses; the scripts project has no React types of its own. */
type Node = unknown;
interface ReactParts {
  createElement(type: unknown, props?: object | null, ...children: Node[]): Node;
  readonly Suspense: unknown;
  lazy(load: () => Promise<{ default: (props: object) => Node }>): unknown;
  useEffect(effect: () => void, deps: readonly unknown[]): void;
  useSyncExternalStore<T>(
    subscribe: (listener: () => void) => () => void,
    snapshot: () => T,
    serverSnapshot: () => T,
  ): T;
}
const React: ReactParts = await import(require.resolve("react"));
const { renderToString } = await import(require.resolve("react-dom/server"));
const { hydrateRoot } = await import(require.resolve("react-dom/client"));
const { RegistryContext, useAtomValue } = await import(require.resolve("@effect/atom-react"));
const { changeProtected } = await import(pathToFileURL(signalPath).href);
const { leaveDocument } = await import(
  new URL(
    "../../.upstream/packages/dashboard-start/src/implementation/document-state.ts",
    import.meta.url,
  ).href
);
hooks.deregister();

const ORGANIZATION = "org-a";
type Result = { readonly _tag: string; readonly value?: unknown };

/** A read the server rendered with `body`, as hydration leaves it in the registry. */
const documentRead = (registry: RegistryType.AtomRegistry, name: string, body: string) => {
  const key = `fixture-boundary-read:${name}`;
  const read = Atom.readable(() => AsyncResult.initial(true)).pipe(
    Atom.serializable({ key, schema: AsyncResult.Schema({ success: Schema.String }) }),
  );
  Hydration.hydrate(registry, [
    {
      "~effect/reactivity/Hydration/DehydratedAtom": true,
      key: `hosted:accepted:${key}`,
      value: {
        body: { _tag: "Success", value: body, waiting: false, timestamp: Date.now() },
        receipt: {
          revisions: [
            { topic: "apps", resource: ORGANIZATION, revision: "1" },
            { topic: "session", resource: ORGANIZATION, revision: "1" },
          ],
          identity: "viewer-a",
        },
      },
      dehydratedAt: Date.now(),
    },
  ]);
  return changeProtected(ORGANIZATION, ["apps"])(read) as AtomType.Atom<Result>;
};

const h = React.createElement;
/** What a page shows for a read: its body, or the loading state a mismatch would render. */
function Shown({ read, label }: { read: AtomType.Atom<Result>; label: string }) {
  const result = useAtomValue(read);
  return h("p", { id: label }, result._tag === "Success" ? String(result.value) : "loading");
}
/** The dashboard root marks the document once its first effect runs, as the real shell does. */
function Shell({ children }: { children: Node }) {
  React.useEffect(() => {
    document.documentElement.dataset.hydrated = "";
  }, []);
  return h("main", null, children);
}

test("a Suspense boundary that hydrates after the shell and an idle moment shows the server's values", async () => {
  // The server's markup: the shell's read and, inside a boundary, the page's read, both loaded.
  const page = (inner: Node) =>
    h(Shell, null, [
      h("p", { id: "shell", key: "shell" }, "inventory body"),
      h(React.Suspense, { fallback: h("p", null, "pending"), key: "page" }, inner),
    ]);
  const html = renderToString(page(h("p", { id: "page" }, "app body")));

  const registry = AtomRegistry.make();
  const inventory = documentRead(registry, "inventory", "inventory body");
  const app = documentRead(registry, "app", "app body");
  // The page's code arrives only when the test lets it, so its boundary hydrates late on purpose.
  let release!: () => void;
  const code = new Promise<void>((resolve) => (release = resolve));
  let hydrated!: () => void;
  const pageHydrated = new Promise<void>((resolve) => (hydrated = resolve));
  function Page() {
    React.useEffect(() => hydrated(), []);
    return h(Shown, { read: app, label: "page" });
  }
  const LatePage = React.lazy(() => code.then(() => ({ default: Page })));

  const container = document.createElement("div");
  container.innerHTML = html;
  document.body.append(container);
  const recoverable: unknown[] = [];
  const root = hydrateRoot(
    container,
    h(
      RegistryContext.Provider,
      { value: registry },
      h(Shell, null, [
        h(Shown, { read: inventory, label: "shell", key: "shell" }),
        h(React.Suspense, { fallback: h("p", null, "pending"), key: "page" }, h(LatePage)),
      ]),
    ),
    { onRecoverableError: (error: unknown) => void recoverable.push(error) },
  );
  try {
    // The shell hydrates and marks the document; then the browser goes idle, as it may between
    // React's passes over server-rendered boundaries.
    await until(() => document.documentElement.hasAttribute("data-hydrated"), "the shell's effect");
    await pastIdleFallback();
    release();
    await Promise.race([pageHydrated, deadline("the page's boundary to hydrate")]);
    assert.deepEqual(recoverable, [], "no hydration mismatch, so no recoverable error");
    assert.equal(container.querySelector("#page")?.textContent, "app body");
    assert.equal(container.querySelector("#shell")?.textContent, "inventory body");
  } finally {
    root.unmount();
    container.remove();
    registry.dispose();
  }
});

/**
 * The server's page inside a late boundary, and the router's matches in a store outside React, as
 * the router's own are: a navigation changes them whether or not the page has hydrated.
 */
function navigable(registry: RegistryType.AtomRegistry, navigateOnMount: boolean) {
  const inventory = documentRead(registry, "inventory", "inventory body");
  const app = documentRead(registry, "app", "app body");
  const other = documentRead(registry, "other", "other body");
  let page = "app";
  const listeners = new Set<() => void>();
  // What a route load to another page does here: it leaves the document, then its matches change.
  const navigate = () => {
    leaveDocument(registry);
    page = "next";
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  let release!: () => void;
  const code = new Promise<void>((resolve) => (release = resolve));
  function AppPage() {
    React.useEffect(() => {
      if (navigateOnMount) navigate();
    }, []);
    return h(Shown, { read: app, label: "page" });
  }
  const LatePage = React.lazy(() => code.then(() => ({ default: AppPage })));
  let shown!: () => void;
  const nextShown = new Promise<void>((resolve) => (shown = resolve));
  function NextPage() {
    React.useEffect(() => shown(), []);
    return h(Shown, { read: other, label: "next" });
  }
  function Pages() {
    const current = React.useSyncExternalStore(
      subscribe,
      () => page,
      () => page,
    );
    return current === "app" ? h(LatePage) : h(NextPage);
  }
  const tree = h(
    RegistryContext.Provider,
    { value: registry },
    h(Shell, null, [
      h(Shown, { read: inventory, label: "shell", key: "shell" }),
      h(React.Suspense, { fallback: h("p", null, "pending"), key: "page" }, h(Pages)),
    ]),
  );
  return { tree, navigate, release, nextShown };
}
const serverPage = () =>
  renderToString(
    h(Shell, null, [
      h("p", { id: "shell", key: "shell" }, "inventory body"),
      h(
        React.Suspense,
        { fallback: h("p", null, "pending"), key: "page" },
        h("p", { id: "page" }, "app body"),
      ),
    ]),
  );
async function hydrate(tree: Node) {
  const container = document.createElement("div");
  container.innerHTML = serverPage();
  document.body.append(container);
  const recoverable: unknown[] = [];
  const root = hydrateRoot(container, tree, {
    onRecoverableError: (error: unknown) => void recoverable.push(error),
  });
  await until(() => document.documentElement.hasAttribute("data-hydrated"), "the shell's effect");
  await pastIdleFallback();
  return { container, recoverable, root };
}

test("a page that navigates in code right after it mounts has hydrated from the server's values first", async () => {
  const registry = AtomRegistry.make();
  const page = navigable(registry, true);
  const { container, recoverable, root } = await hydrate(page.tree);
  try {
    page.release();
    await Promise.race([page.nextShown, deadline("the next page to render")]);
    assert.deepEqual(recoverable, [], "no hydration mismatch, so no recoverable error");
    assert.equal(container.querySelector("#shell")?.textContent, "inventory body");
    assert.equal(
      container.querySelector("#next")?.textContent,
      "loading",
      "a new page waits for the feed",
    );
  } finally {
    root.unmount();
    container.remove();
    registry.dispose();
  }
});

test("a navigation from outside a page that has not hydrated yet still ends on the next page, interactive", async () => {
  const registry = AtomRegistry.make();
  const page = navigable(registry, false);
  const { container, root } = await hydrate(page.tree);
  try {
    // React hydrates the waiting boundary with the router's new matches, so their markup differs
    // from the server's whatever the reads show. React then renders the tree afresh in the browser,
    // where every read is a new one and waits for the feed, and the page goes on to the next one.
    page.navigate();
    page.release();
    await Promise.race([page.nextShown, deadline("the next page to render")]);
    assert.equal(container.querySelector("#next")?.textContent, "loading");
    assert.equal(container.querySelector("#page"), null, "the server's page is gone");
  } finally {
    root.unmount();
    container.remove();
    registry.dispose();
  }
});

/** Waits for `ready`, a turn of the event loop at a time, failing by name after five seconds. */
async function until(ready: () => boolean, what: string) {
  const end = Date.now() + 5_000;
  while (!ready()) {
    if (Date.now() > end) throw new Error(`waited 5 s for ${what}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
}
function deadline(what: string) {
  return new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`waited 5 s for ${what}`)), 5_000).unref(),
  );
}
