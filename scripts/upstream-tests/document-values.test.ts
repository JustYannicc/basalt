import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  applyStreamedAtoms,
  documentParsed,
  followDocumentStream,
} from "../../.upstream/packages/dashboard-start/src/implementation/hydrate-atoms.ts";
import {
  documentStreamingAtom,
  leaveDocument,
  leaveOnRouteLoad,
  whenDocumentLeft as whenLeft,
} from "../../.upstream/packages/dashboard-start/src/implementation/document-state.ts";

// The registry from the same copy of effect the dashboard's modules use.
const require = createRequire(
  fileURLToPath(
    new URL("../../.upstream/packages/dashboard-start/src/implementation/", import.meta.url),
  ),
);
const { AtomRegistry } = await import(require.resolve("effect/reactivity"));

type Values = ReadonlyArray<{
  readonly "~effect/reactivity/Hydration/DehydratedAtom": true;
  readonly key: string;
  readonly value: unknown;
  readonly dehydratedAt: number;
}>;
const value = (key: string): Values => [
  { "~effect/reactivity/Hydration/DehydratedAtom": true, key, value: null, dehydratedAt: 0 },
];
const streamed = () => {
  let controller!: ReadableStreamDefaultController<Values>;
  const stream = new ReadableStream<Values>({ start: (c) => void (controller = c) });
  return { controller, reader: stream.getReader() };
};
/** What `apply` received; each value is one this file streamed, so it carries its key. */
type Applied = ReadonlyArray<unknown>;
const keys = (applied: Applied[]) =>
  applied.flatMap((values) => values.map((entry) => (entry as { readonly key: string }).key));
const turns = async (n: number) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};
const never = new Promise<void>(() => {});

test("the stream's values are applied as they come, until its end", async () => {
  const { controller, reader } = streamed();
  const applied: Applied[] = [];
  let resolved = false;
  const waiting = applyStreamedAtoms(reader, (values) => applied.push(values), never).then(() => {
    resolved = true;
  });
  // The shell's value arrives in a later chunk of the document, after this script ran.
  await turns(5);
  assert.equal(resolved, false, "the stream has not ended");
  controller.enqueue(value("apps:get"));
  await turns(5);
  assert.deepEqual(keys(applied), ["apps:get"]);
  assert.equal(resolved, false, "the stream has not ended yet");
  controller.close();
  await waiting;
  assert.deepEqual(keys(applied), ["apps:get"]);
});

test("a document that ended without the stream's end applies what it carried and stops waiting", async () => {
  const { controller, reader } = streamed();
  const applied: Applied[] = [];
  // Cut off midway: two values arrived, the stream was never ended, the document was parsed.
  controller.enqueue(value("inventory"));
  controller.enqueue(value("apps:get"));
  await applyStreamedAtoms(reader, (values) => applied.push(values), Promise.resolve());
  assert.deepEqual(keys(applied), ["inventory", "apps:get"]);
  // A value that still arrives later is applied, without holding hydration.
  controller.enqueue(value("late"));
  await turns(5);
  assert.deepEqual(keys(applied), ["inventory", "apps:get", "late"]);
});

test("a parsed document with nothing more in the stream ends it at once", async () => {
  const { reader } = streamed();
  const applied: Applied[] = [];
  await applyStreamedAtoms(reader, (values) => applied.push(values), Promise.resolve());
  assert.deepEqual(applied, []);
});

test("the document ending while the stream is open ends it", async () => {
  const { reader } = streamed();
  let parse!: () => void;
  const parsed = new Promise<void>((resolve) => void (parse = resolve));
  let resolved = false;
  const waiting = applyStreamedAtoms(reader, () => {}, parsed).then(() => {
    resolved = true;
  });
  await turns(5);
  assert.equal(resolved, false);
  parse();
  await waiting;
  assert.equal(resolved, true);
});

test("a failed stream ends the wait with its error, for the caller to report", async () => {
  const { controller, reader } = streamed();
  const waiting = applyStreamedAtoms(reader, () => {}, never);
  controller.error(new Error("stream cut"));
  await assert.rejects(waiting, /stream cut/);
});

test("the document counts as parsed once it is no longer loading", async () => {
  assert.equal(
    await Promise.race([
      documentParsed({ readyState: "interactive", addEventListener: () => {} }).then(() => true),
      turns(3).then(() => false),
    ]),
    true,
  );
  const events = new EventEmitter();
  let done = false;
  void documentParsed({
    readyState: "loading",
    addEventListener: ((name: string, listener: () => void) =>
      events.once(name, listener)) as unknown as Document["addEventListener"],
  }).then(() => {
    done = true;
  });
  await turns(3);
  assert.equal(done, false);
  events.emit("DOMContentLoaded");
  await turns(3);
  assert.equal(done, true);
});

/** A registry following a document stream the test controls, and how its document ends. */
const followed = () => {
  let control!: ReadableStreamDefaultController<Values>;
  const stream = new ReadableStream<Values>({ start: (c) => void (control = c) });
  let parse!: () => void;
  const parsed = new Promise<void>((resolve) => void (parse = resolve));
  const registry = AtomRegistry.make();
  const following = followDocumentStream(registry, stream, parsed);
  following.catch(() => {});
  return {
    registry,
    control,
    parse,
    following,
    streaming: () => registry.get(documentStreamingAtom),
  };
};

test("the document counts as streaming until the stream's end marker", async () => {
  const { control, following, streaming } = followed();
  assert.equal(streaming(), true);
  control.enqueue(value("apps:get"));
  await turns(5);
  assert.equal(streaming(), true, "a value is not the end");
  control.close();
  await following;
  assert.equal(streaming(), false);
});

test("a stream that breaks ends the waiting with its error", async () => {
  const { control, following, streaming } = followed();
  control.error(new Error("connection lost"));
  await assert.rejects(following, /connection lost/);
  assert.equal(streaming(), false);
});

test("a stream cut off midway, with no end marker, ends with the parsed document", async () => {
  const { control, parse, following, streaming } = followed();
  control.enqueue(value("inventory"));
  await turns(5);
  assert.equal(streaming(), true);
  // The connection closed: the browser finishes parsing what came, and no marker ever arrives.
  parse();
  await following;
  assert.equal(streaming(), false);
});

test("a stream that neither ends nor finishes its document stops counting once the router leaves it", async () => {
  const { registry, streaming } = followed();
  await turns(5);
  assert.equal(streaming(), true);
  leaveDocument(registry);
  assert.equal(streaming(), false);
});

test("a load stopped before its end counts as parsed, though DOMContentLoaded never comes", async () => {
  const events = new EventEmitter();
  const target = {
    readyState: "loading" as DocumentReadyState,
    addEventListener: ((name: string, listener: () => void) =>
      events.on(name, listener)) as unknown as Document["addEventListener"],
  };
  let done = false;
  void documentParsed(target).then(() => {
    done = true;
  });
  await turns(3);
  assert.equal(done, false);
  // Stopping the load leaves the document no longer loading, with no DOMContentLoaded.
  target.readyState = "interactive";
  events.emit("readystatechange");
  await turns(3);
  assert.equal(done, true);
});

test("the router's loads leave the document, except the one it starts while it mounts to the document's own location", () => {
  type Load = { readonly fromLocation?: unknown; readonly toLocation: { readonly href: string } };
  const listeners: Array<(load: Load) => void> = [];
  const router: {
    latestLocation: { readonly href: string };
    readonly subscribe: (event: "onBeforeLoad", listener: (load: Load) => void) => () => void;
  } = {
    latestLocation: { href: "/org/a/apps/app-1?view=accounts" },
    subscribe: (event: "onBeforeLoad", listener: (load: Load) => void) => {
      assert.equal(event, "onBeforeLoad");
      listeners.push(listener);
      return () => {};
    },
  };
  // As the router does, its latest location becomes each load's target before it announces it.
  const send = (load: Load) => {
    router.latestLocation = load.toLocation;
    for (const listener of listeners) listener(load);
  };
  const leavesAfter = (loads: Load[]) => {
    listeners.length = 0;
    router.latestLocation = { href: "/org/a/apps/app-1?view=accounts" };
    const registry = AtomRegistry.make();
    let left = false;
    leaveOnRouteLoad(router, registry);
    whenLeft(registry, () => {
      left = true;
    });
    for (const load of loads) send(load);
    return left;
  };
  const mountLoad = { toLocation: { href: "/org/a/apps/app-1?view=accounts" } };
  // Finishing a match the server left pending, with nothing resolved yet: the same document.
  assert.equal(leavesAfter([mountLoad]), false);
  // A link followed before that load settled: nothing resolved either, but another page.
  assert.equal(leavesAfter([mountLoad, { toLocation: { href: "/org/a/apps" } }]), true);
  // A load from the page on screen.
  assert.equal(
    leavesAfter([
      { fromLocation: { href: "/org/a/apps/app-1" }, toLocation: { href: "/org/a/apps/app-1" } },
    ]),
    true,
  );
});
