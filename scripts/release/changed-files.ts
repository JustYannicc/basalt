import { spawnSync } from "node:child_process";
import type * as AlchemyPlan from "alchemy/Plan";
import { ChildProcessFailure, childReport, notStarted } from "../failure/child.ts";

/**
 * The files a release changes since the commit production runs now, as repository paths. Files of
 * the prepared upstream tree are named `.upstream/<path>`: this repository holds them only as
 * carried patches, so a changed patch stands for every file it touches, in either version.
 */
export interface ChangedFiles {
  readonly deployed: string;
  readonly files: ReadonlySet<string>;
  /** The upstream pin moved, so prepared files no patch names can differ too. */
  readonly upstreamPin: boolean;
  /**
   * For each changed dependency patch in the prepared tree (`.upstream/patches/<name>@<version>.patch`)
   * that a changed carry rewrites: the package files the carry's changed lines fall in, and whether
   * some changed line sat in no file section the carry shows, so its file is unknown.
   */
  readonly dependencyPatches: ReadonlyMap<
    string,
    { readonly files: readonly string[]; readonly unknown: boolean }
  >;
  /** Where `files` came from: the commits' own diff, changed carries' targets, the stamps. */
  readonly counts: {
    readonly byCommit: number;
    readonly fromCarries: number;
    readonly stamps: number;
  };
}

const SHA = /^[a-f0-9]{40}$/u;

/**
 * Written by the upstream preparation from the release commit itself (prepare-upstream.ts), so
 * they differ between any two releases although no commit changes them.
 */
export const perReleaseFiles = [
  ".upstream/apps/hosted/cloud/src/implementation/production-ops-release.ts",
  ".upstream/apps/hosted/server/src/implementation/catalog-app-release.ts",
  ".upstream/apps/hosted/server/src/implementation/pool-worker-revision.ts",
];

/**
 * A row an apply began and did not finish. Most still hold what came before that apply; a
 * `replaced` one holds the new generation, but its apply's clean-up failed, so it did not finish.
 */
const inFlight = new Set(["creating", "updating", "deleting", "replacing", "replaced"]);

/**
 * The commit State's last apply ran, from the plan's own State rows: every settled command that
 * records the release commit (`GITHUB_SHA`, the budget checks that run on every release) must
 * name the same one. Anything else is unknown; no account is read for it. So is any row an apply
 * left unfinished: the commands can have recorded the new commit while that row kept the old
 * code, and every line diffing from the new commit would then miss what that row still lacks.
 */
export function deployedCommit(plan: AlchemyPlan.Plan): string | undefined {
  const named = new Set<string>();
  for (const node of [...Object.values(plan.resources), ...Object.values(plan.deletions)]) {
    const state = node?.state as
      | { resourceType?: unknown; status?: unknown; props?: { env?: Record<string, unknown> } }
      | undefined;
    if (inFlight.has(String(state?.status))) return undefined;
    if (state?.resourceType !== "Command.Exec") continue;
    if (state.status !== "created" && state.status !== "updated") continue;
    const sha = state.props?.env?.GITHUB_SHA;
    if (sha !== undefined) named.add(String(sha));
  }
  const [only, ...rest] = named;
  return only !== undefined && rest.length === 0 && SHA.test(only) ? only : undefined;
}

/**
 * The files a patch changes, by the paths its headers name (relative to the upstream root). Git's
 * own headers when it has them: a removed line can also start with `--- a/`.
 */
export const patchTargets = (patch: string) => {
  const git = [...patch.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gmu)];
  const headers = git.length
    ? git.flatMap((match) => [match[1]!, match[2]!])
    : [...patch.matchAll(/^(?:---|\+\+\+) [ab]\/(\S+)/gmu)].map((match) => match[1]!);
  return [...new Set(headers)];
};

/**
 * A patch's sections by the file each changes, without the lines a re-base moves (`index`, hunk
 * offsets), so a carry only re-based or changed in one file names only what really differs.
 */
const patchSections = (patch: string) => {
  const sections = new Map<string, string>();
  // format-patch's signature (`-- ` then the git version) closes the last section, not a file's.
  const body = patch.replace(/\n-- \n[^\n]*\n*$/u, "\n");
  for (const section of body.split(/^(?=diff --git )/mu)) {
    const header = /^diff --git a\/(\S+) b\/(\S+)$/mu.exec(section);
    if (!header) continue;
    const body = section
      .split("\n")
      .filter((line) => !line.startsWith("index ") && !line.startsWith("@@"))
      .join("\n");
    for (const target of new Set([header[1]!, header[2]!]))
      sections.set(target, (sections.get(target) ?? "") + body);
  }
  return sections;
};

/** The upstream files two versions of one carry change differently; a patch without git headers, all. */
export const carryTargets = (before: string | undefined, after: string | undefined) => {
  const texts = [before, after].filter((text) => text !== undefined);
  // Sections compare only text git wrote out in full: no binary change (its only difference can be
  // the `index` line) and no file header before the first `diff --git`.
  const whole = (text: string) =>
    /^diff --git /mu.test(text) &&
    !/^(Binary files |GIT binary patch)/mu.test(text) &&
    !/^\+\+\+ /mu.test(text.split(/^diff --git /mu)[0]!);
  // Falling back, every file either kind of header names; a removed line read as one only adds a name.
  const every = (text: string) => [
    ...patchTargets(text),
    ...[...text.matchAll(/^(?:---|\+\+\+) [ab]\/(\S+)/gmu)].map((match) => match[1]!),
  ];
  if (!texts.every(whole)) return [...new Set(texts.flatMap(every))];
  const [from, to] = [before, after].map((text) =>
    text === undefined ? new Map<string, string>() : patchSections(text),
  );
  return [...new Set([...from!.keys(), ...to!.keys()])].filter(
    (target) => from!.get(target) !== to!.get(target),
  );
};

/** A dependency patch by Bun's `patches/<name>@<version>.patch` naming, as a carry targets it. */
const dependencyPatch = /^patches\/[^/]+@[^/]+\.patch$/u;

/**
 * Inside a carry that rewrites a dependency patch, its changed lines by the package file they fall
 * in: a nested `diff --git` header in the carry's hunk names the file the lines after it belong to.
 * Lines before any header the hunk shows go under "", a file that is not known.
 */
const nestedChanges = (carry: string, target: string) => {
  const changes = new Map<string, string>();
  // format-patch's signature (`-- ` then the git version) is no changed line of any file.
  const body = carry.replace(/\n-- \n[^\n]*\n*$/u, "\n");
  let located = false;
  for (const section of body.split(/^(?=diff --git )/mu)) {
    const header = /^diff --git a\/(\S+) b\/(\S+)$/mu.exec(section);
    if (!header || (header[1] !== target && header[2] !== target)) continue;
    located = true;
    for (const hunk of section.split(/^@@[^\n]*\n/mu).slice(1)) {
      let file = "";
      for (const line of hunk.split("\n")) {
        const nested = /^.diff --git a\/(\S+) b\/\S+$/u.exec(line);
        if (nested) file = nested[1]!;
        if (line.startsWith("+") || line.startsWith("-"))
          changes.set(file, `${changes.get(file) ?? ""}${line}\n`);
      }
    }
  }
  // A carry without git headers still names this target (carryTargets' fallback), but no section
  // here holds its lines: what it changes inside the dependency patch is not known.
  if (!located) changes.set("", body);
  return changes;
};

/** The package files two versions of one carry change differently inside a dependency patch. */
export const nestedTargets = (
  before: string | undefined,
  after: string | undefined,
  target: string,
) => {
  const [from, to] = [before, after].map((text) =>
    text === undefined ? new Map<string, string>() : nestedChanges(text, target),
  );
  const differ = [...new Set([...from!.keys(), ...to!.keys()])].filter(
    (file) => from!.get(file) !== to!.get(file),
  );
  return { files: differ.filter(Boolean).sort(), unknown: differ.includes("") };
};

class OutOfTime extends Error {}

/**
 * `git diff --name-only <deployed>..<candidate>` in the checkout, with each changed carry's files.
 * Undefined when either commit is not in the checkout, or when reading them takes past `withinMs`:
 * these calls block, so the deploy's own bound on the reasons cannot cut them short.
 */
export function changedFiles(
  root: string,
  deployed: string | undefined,
  candidate: string,
  withinMs = 30_000,
): ChangedFiles | undefined {
  if (!deployed) return undefined;
  const deadline = Date.now() + withinMs;
  const git = (...args: string[]) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new OutOfTime();
    const result = spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024,
      timeout: left,
      killSignal: "SIGKILL",
    });
    if (!result.error && result.status === 0) return result.stdout;
    const ended =
      result.error && Reflect.get(result.error, "code") !== "ETIMEDOUT"
        ? notStarted(result.error)
        : { exitCode: result.status, signal: result.signal };
    // Callers turn any failure into "unknown" and print a fixed line, so this tail stays in the error.
    throw new ChildProcessFailure(
      childReport("git", ended, { stdout: "", stderr: result.stderr ?? "" }, process.env),
    );
  };
  let from: string;
  let to: string;
  let names: string[];
  try {
    from = git("rev-parse", "--verify", `${deployed}^{commit}`).trim();
    to = git("rev-parse", "--verify", `${candidate}^{commit}`).trim();
    names = git("diff", "--name-only", "--no-renames", "-z", `${from}..${to}`)
      .split("\0")
      .filter(Boolean);
  } catch {
    return undefined;
  }
  const files = new Set(names);
  const dependencyPatches = new Map<string, { files: string[]; unknown: boolean }>();
  try {
    carries(names, from, to, git, deadline, files, dependencyPatches);
  } catch {
    // Out of time: a partial set would name too few files, so none is named.
    return undefined;
  }
  const fromCarries = files.size - names.length;
  if (from !== to) for (const file of perReleaseFiles) files.add(file);
  return {
    deployed: from,
    files,
    upstreamPin: names.includes("upstream.json"),
    dependencyPatches,
    counts: {
      byCommit: names.length,
      fromCarries,
      stamps: files.size - names.length - fromCarries,
    },
  };
}

function carries(
  names: readonly string[],
  from: string,
  to: string,
  git: (...args: string[]) => string,
  deadline: number,
  files: Set<string>,
  dependencyPatches: Map<string, { files: string[]; unknown: boolean }>,
) {
  for (const name of names) {
    if (!/^patches\/[^/]+\.patch$/u.test(name)) continue;
    const [before, after] = [from, to].map((commit) => {
      try {
        return git("show", `${commit}:${name}`);
      } catch (error) {
        if (error instanceof OutOfTime || Date.now() >= deadline) throw new OutOfTime();
        // Added or retired in this range: the other side names its files.
        return undefined;
      }
    });
    for (const target of carryTargets(before, after)) {
      files.add(`.upstream/${target}`);
      if (!dependencyPatch.test(target)) continue;
      const nested = nestedTargets(before, after, target);
      const known = dependencyPatches.get(`.upstream/${target}`);
      dependencyPatches.set(`.upstream/${target}`, {
        files: [...new Set([...(known?.files ?? []), ...nested.files])].sort(),
        unknown: Boolean(known?.unknown) || nested.unknown,
      });
    }
  }
}
