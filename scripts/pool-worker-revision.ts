import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/**
 * The pool Worker's entry, and the one generated module both the Worker and the tools service
 * import its revision from, beside the other generated upstream inputs.
 */
export const poolWorkerEntry = "src/pool/worker.ts";
export const poolWorkerRevisionModule =
  ".upstream/apps/hosted/server/src/implementation/pool-worker-revision.ts";
/** The Worker's compatibility date and flags: the deployment reads them, the bundle doesn't. */
export const poolWorkerCompatibilityModule = "src/pool/worker-compatibility.ts";
/** Every package the Worker bundles resolves from the prepared upstream's lockfile. */
export const poolWorkerLockfile = ".upstream/bun.lock";
/** Alchemy bundles the Worker, so its whole closure is an input whether or not the Worker imports it. */
const bundler = "alchemy";
/**
 * The release commit. It is no input of the Worker's: it stands in only for an input the revision
 * can't see, so such an input moves the revision with every release, as before the revision
 * followed content.
 */
const releaseModule = ".upstream/apps/hosted/cloud/src/implementation/production-ops-release.ts";

// Every relative import, whatever its clause: a static `from`, a side-effect import, a literal
// dynamic import, or a type import.
const specifiers =
  /\bfrom\s*["'](\.{1,2}\/[^"']+)["']|\bimport\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)|^\s*import\s*["'](\.{1,2}\/[^"']+)["']/gm;
const packageSpecifiers =
  /\bfrom\s*["']([@a-z][\w.@/:-]*)["']|\bimport\s*\(\s*["']([@a-z][\w.@/:-]*)["']\s*\)|^\s*import\s*["']([@a-z][\w.@/:-]*)["']/gm;
/**
 * Imports the walk can't follow: a dynamic import of anything but a plain string, a subpath import
 * (`#...`), and `require`. Each counts as unseen, so the revision never passes over one.
 */
const unfollowable =
  /\bimport\s*\(\s*(?!["'][^"'`$]*["']\s*\))|\b(?:from|import)\s*\(?\s*["']#|\brequire\s*\(/g;
// Provided by the runtime, which the compatibility date and flags pin.
const platformModule = /^(?:node|cloudflare):/;
// Sources the walk reads for imports: TypeScript and JavaScript alike.
const walked = /\.(?:[cm]?[jt]sx?)$/;

function resolveLocal(from: string, specifier: string): string | null {
  const base = resolve(dirname(from), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")])
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  return null;
}

function packageName(specifier: string) {
  const parts = specifier.split("/");
  const length = specifier.startsWith("@") ? 2 : 1;
  return {
    name: parts.slice(0, length).join("/"),
    subpath: [".", ...parts.slice(length)].join("/"),
  };
}

/**
 * Every file an export entry can name, declarations aside. Which condition the bundler takes
 * depends on its settings and the keys' order, so all of them are inputs: a change to any of
 * them moves the revision.
 */
function exportTargets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(exportTargets);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([condition, target]) =>
    condition === "types" ? [] : exportTargets(target),
  );
}

type Resolved =
  | { kind: "registry"; name: string; lockfile: string }
  | { kind: "source"; files: string[] };

/** The nearest bun.lock at or above `directory` inside the tree, as a repository path. */
function nearestLockfile(root: string, directory: string): string | undefined {
  if (relative(root, directory).startsWith("..")) return undefined;
  for (let current = directory; ; current = dirname(current)) {
    if (existsSync(join(current, "bun.lock"))) return relative(root, join(current, "bun.lock"));
    if (current === root || dirname(current) === current) return undefined;
  }
}

/**
 * Where a package import lands: an installed package by name and the lockfile that installed it,
 * or a workspace package's source files.
 */
function resolvePackage(root: string, from: string, specifier: string): Resolved | undefined {
  const { name, subpath } = packageName(specifier);
  let directory = dirname(from);
  let found: string | undefined;
  let modules: string | undefined;
  for (;;) {
    const candidate = join(directory, "node_modules", name);
    if (existsSync(candidate)) {
      found = realpathSync(candidate);
      modules = realpathSync(join(directory, "node_modules"));
      break;
    }
    if (directory === root || dirname(directory) === directory) break;
    directory = dirname(directory);
  }
  if (!found || !modules) return undefined;
  // An installed package: the lockfile nearest the node_modules that holds it installed it, as
  // the root's link to the cloud workspace's or the telemetry module's own.
  if (found.includes(`${sep}node_modules${sep}`)) {
    const lockfile = nearestLockfile(root, dirname(modules));
    return lockfile ? { kind: "registry", name, lockfile } : undefined;
  }
  // A workspace package: its sources are followed as the Worker's own are.
  let manifest: { exports?: unknown; module?: unknown; main?: unknown };
  try {
    manifest = JSON.parse(readFileSync(join(found, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
  const map = manifest.exports;
  // `exports` names subpaths with keys that start with a dot; otherwise it is the root's target.
  const subpaths =
    typeof map === "object" && map !== null && !Array.isArray(map)
      ? Object.keys(map).some((key) => key.startsWith("."))
      : false;
  const entry =
    map === undefined
      ? subpath === "."
        ? [manifest.module, manifest.main].filter((value) => value !== undefined)
        : subpath
      : subpaths
        ? (map as Record<string, unknown>)[subpath]
        : subpath === "."
          ? map
          : undefined;
  const targets = exportTargets(Array.isArray(entry) && entry.length === 0 ? "./index.ts" : entry);
  const files = targets
    .map((target) => resolveLocal(join(found, "package.json"), target))
    .filter((file): file is string => file !== null);
  // Only a target that exists can be bundled; none existing is a gap.
  return files.length ? { kind: "source", files } : undefined;
}

export interface PoolWorkerInputs {
  /** Repository paths of every source the Worker bundles, its workspace packages' included. */
  readonly files: string[];
  /**
   * Installed packages it imports, and the bundler, as `lockfile#name`; their lockfile closure is
   * folded in.
   */
  readonly packages: string[];
  /** Imports the walk could not follow, or lockfile entries it could not find. */
  readonly unseen: string[];
}

/**
 * Every source the pool Worker bundles, followed from its entry through relative imports and into
 * workspace packages, and the registry packages it imports. What it cannot follow it names, so the
 * revision treats that as changed (`poolWorkerRevision`).
 */
export function poolWorkerInputs(root: string): PoolWorkerInputs {
  // Packages resolve through links, so every path is taken from the real tree.
  const real = realpathSync(root);
  const path = (file: string) => relative(real, file).split("\\").join("/");
  const own = resolve(real, poolWorkerRevisionModule);
  const seen = new Set<string>();
  const packages = new Set<string>([`${poolWorkerLockfile}#${bundler}`]);
  const unseen = new Set<string>();
  const pending = [resolve(real, poolWorkerEntry)];
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file) || file === own) continue;
    seen.add(file);
    // Its path would name this machine's layout, which another machine doesn't share.
    if (path(file).startsWith("../")) unseen.add(`${path(file)} (outside the tree)`);
    if (!walked.test(file)) continue;
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(unfollowable))
      unseen.add(`${path(file)}: ${match[0].trim()}... (an import the walk can't follow)`);
    for (const match of source.matchAll(specifiers)) {
      const specifier = match[1] ?? match[2] ?? match[3]!;
      // The revision's own module holds only what this computes, written after it.
      if (resolve(dirname(file), specifier) === own) continue;
      const next = resolveLocal(file, specifier);
      if (next) pending.push(next);
      else unseen.add(`${path(file)}: ${specifier}`);
    }
    for (const match of source.matchAll(packageSpecifiers)) {
      const specifier = match[1] ?? match[2] ?? match[3]!;
      if (platformModule.test(specifier)) continue;
      const found = resolvePackage(real, file, specifier);
      if (!found) unseen.add(`${path(file)}: ${specifier}`);
      else if (found.kind === "registry") packages.add(`${found.lockfile}#${found.name}`);
      else pending.push(...found.files);
    }
  }
  return {
    files: [...seen]
      .filter((file) => !path(file).startsWith("../"))
      .map(path)
      .sort(),
    packages: [...packages].sort(),
    unseen: [...unseen].sort(),
  };
}

/** Every local file the pool Worker imports, its workspace packages' included. */
export const poolWorkerSources = (root: string) => poolWorkerInputs(root).files;

type LockEntry = [
  string,
  string?,
  { [field: string]: Record<string, string> | string[] }?,
  string?,
];

// bun.lock is JSON with trailing commas.
const parseLock = (text: string) =>
  JSON.parse(text.replace(/,(\s*[}\]])/g, "$1")) as {
    packages?: Record<string, LockEntry>;
    patchedDependencies?: Record<string, string>;
  };

/** A nested lockfile key's package names: `a/@s/b/c` is a, @s/b and c. */
function keyNames(key: string) {
  const names: string[] = [];
  const parts = key.split("/");
  for (let index = 0; index < parts.length; index++)
    names.push(parts[index]!.startsWith("@") ? `${parts[index]}/${parts[++index]}` : parts[index]!);
  return names;
}

/** The entry a dependency of `parent` resolves to: the nearest nested copy, then the hoisted one. */
function dependencyKey(packages: Record<string, LockEntry>, parent: string, dependency: string) {
  const names = keyNames(parent);
  for (let length = names.length; length > 0; length--) {
    const key = `${names.slice(0, length).join("/")}/${dependency}`;
    if (key in packages) return key;
  }
  return dependency;
}

/**
 * The lockfile entries of `roots` and everything they depend on: name, version and integrity, so a
 * package that moves anywhere in the closure moves the revision.
 */
export function poolWorkerLockEntries(root: string, roots: readonly string[], unseen: Set<string>) {
  const entries: string[] = [];
  const byLockfile = new Map<string, string[]>();
  for (const entry of roots) {
    const at = entry.lastIndexOf("#");
    const lockfile = entry.slice(0, at);
    byLockfile.set(lockfile, [...(byLockfile.get(lockfile) ?? []), entry.slice(at + 1)]);
  }
  for (const [lockfile, names] of [...byLockfile].sort(([left], [right]) =>
    left < right ? -1 : 1,
  ))
    entries.push(...lockClosure(root, lockfile, names, unseen));
  return entries;
}

function lockClosure(
  root: string,
  lockfile: string,
  roots: readonly string[],
  unseen: Set<string>,
) {
  const path = join(root, lockfile);
  if (!existsSync(path)) {
    unseen.add(lockfile);
    return [];
  }
  const lock = parseLock(readFileSync(path, "utf8"));
  const packages = lock.packages ?? {};
  const patches = lock.patchedDependencies ?? {};
  const seen = new Set<string>();
  const entries: string[] = [];
  const visit = (key: string, optional: boolean) => {
    if (seen.has(key)) return;
    const entry = packages[key];
    if (!entry) {
      if (!optional) unseen.add(`${lockfile}: ${key}`);
      return;
    }
    seen.add(key);
    // A workspace entry names no content of its own: the walk follows workspace sources instead.
    if (entry[0].includes("@workspace:")) unseen.add(`${lockfile}: ${key} (workspace)`);
    entries.push(`${lockfile}\0${key}\0${JSON.stringify(entry)}`);
    // A patch changes what the bundle holds without moving the entry: its bytes are an input.
    const patch = patches[entry[0]];
    if (patch !== undefined) {
      const file = join(dirname(path), patch);
      if (existsSync(file))
        entries.push(
          `${lockfile}\0${key}\0patch\0${createHash("sha256").update(readFileSync(file)).digest("hex")}`,
        );
      else unseen.add(`${lockfile}: ${entry[0]} patch ${patch}`);
    }
    const meta = entry[2] ?? {};
    const names = (field: string) =>
      Object.keys((meta[field] as Record<string, string> | undefined) ?? {});
    for (const dependency of names("dependencies"))
      visit(dependencyKey(packages, key, dependency), false);
    // Optional and peer dependencies count when installed and are no gap when absent.
    for (const dependency of [...names("optionalDependencies"), ...names("peerDependencies")])
      visit(dependencyKey(packages, key, dependency), true);
  };
  for (const name of roots) visit(name, false);
  return entries.sort();
}

/**
 * What the pool Worker runs, as one hash: its sources and its workspace packages' sources, path
 * and bytes; the lockfile entries of every registry package it imports and of the bundler, with
 * their whole closures; and its compatibility date and flags. Equal content gives an equal
 * revision, so a release that changes none of it uploads nothing.
 *
 * It fails closed: anything the walk could not follow makes the release commit part of the
 * revision, so the revision then moves with every release, as it did before it followed content.
 * Whatever it still can't see, such as env and bindings, the platform's version id covers: a
 * controller drains for any version it hasn't run (`CodeHandover`).
 */
export const poolWorkerRevision = (root: string) => poolWorkerIdentity(root).revision;

/** The revision, and what it could not see (empty when it follows content alone). */
export function poolWorkerIdentity(root: string) {
  const inputs = poolWorkerInputs(root);
  const unseen = new Set(inputs.unseen);
  const entries = poolWorkerLockEntries(root, inputs.packages, unseen);
  const hash = createHash("sha256");
  const compatibility = existsSync(join(root, poolWorkerCompatibilityModule));
  if (!compatibility) unseen.add(poolWorkerCompatibilityModule);
  // The bundler may read the root's TypeScript settings, so they count as inputs either way.
  const settings = readdirSync(root).filter((name) => /^tsconfig(?:\.[\w-]+)?\.json$/u.test(name));
  for (const path of [
    ...inputs.files,
    ...(compatibility ? [poolWorkerCompatibilityModule] : []),
    ...settings.sort(),
  ])
    hash
      .update(path)
      .update("\0")
      .update(readFileSync(join(root, path)))
      .update("\0");
  hash.update("packages\0");
  for (const entry of entries) hash.update(entry).update("\0");
  if (unseen.size) {
    // Every time it is taken, so a revision that moves with each release is never mistaken for one
    // that follows content.
    console.warn(
      `POOL_WORKER_REVISION_UNSEEN ${JSON.stringify({ count: unseen.size, unseen: [...unseen].sort() })}`,
    );
    if (!existsSync(join(root, releaseModule)))
      throw new Error(
        `The pool Worker's revision cannot see ${[...unseen].join("; ")}, and no release commit is prepared to stand in for it`,
      );
    hash.update("unseen\0").update(readFileSync(join(root, releaseModule)));
  }
  const revision = hash.digest("hex");
  return {
    revision,
    unseen: [...unseen].sort(),
    from: unseen.size ? "commit" : "content",
  } as const;
}

/** The line every release plan prints: which identity the pool Worker it would upload has. */
export function poolWorkerIdentityLine(root: string) {
  const { revision, unseen, from } = poolWorkerIdentity(root);
  return from === "content"
    ? `Pool Worker identity: content, revision ${revision}`
    : `Pool Worker identity: commit, because the revision cannot see ${unseen.length} input(s): ${unseen.slice(0, 3).join("; ")}${unseen.length > 3 ? "; ..." : ""}`;
}

/** The 40-hex code candidate the controller and its cells record, derived from the revision alone. */
export const poolWorkerCandidateOf = (revision: string) =>
  createHash("sha256")
    .update("pool-worker-candidate\0")
    .update(revision)
    .digest("hex")
    .slice(0, 40);

/** Where the module sits inside the prepared tools runtime. */
export const poolWorkerRevisionPath =
  "apps/hosted/server/src/implementation/pool-worker-revision.ts";

const revisionSource = (revision: string) =>
  `// Generated by Basalt's upstream preparation from the pool Worker's sources.\nexport const poolWorkerRevision = ${JSON.stringify(revision)};\nexport const poolWorkerCandidate = ${JSON.stringify(poolWorkerCandidateOf(revision))};\n`;

/** The exact module preparation writes; the connector source check compares against it. */
export const poolWorkerRevisionSource = (root: string) => revisionSource(poolWorkerRevision(root));

/**
 * Run after every generated input the Worker imports and every install it bundles from. A revision
 * that can't see an input stops preparation: once the installs are done no preparation has a
 * reason to take the fallback, and one that did would drain the controller on every release while
 * the identity looked like content.
 */
export function writePoolWorkerRevision(root: string, upstream: string): string {
  const { revision, unseen } = poolWorkerIdentity(root);
  if (unseen.length)
    throw new Error(
      `The pool Worker's revision cannot see ${unseen.join("; ")}: install what it imports, or teach the revision to follow it`,
    );
  const target = join(upstream, poolWorkerRevisionPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, revisionSource(revision));
  return revision;
}
