import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const carryPath = /^(?:patches|containers\/pool\/patches)\/(\d{4}-.+)\.(?:patch|json)$/;
const constraintPath = /^architecture\/model\/carries\/(\d{4}-.+)\.c4$/;
const identifier = "[a-zA-Z_][a-zA-Z0-9_-]*";
const statement = new RegExp(
  `^\\s*model\\s*\\{\\s*extend\\s+${identifier}(?:\\.${identifier})*\\s*\\{\\s*metadata\\s*\\{\\s*constraint\\s+("(?:[^"\\\\]|\\\\.)*")\\s*;?\\s*\\}\\s*\\}\\s*\\}\\s*$`,
);

export function hasConstraint(source: string) {
  const match = statement.exec(source);
  if (!match) return false;
  try {
    return String(JSON.parse(match[1]!)).trim().length > 0;
  } catch {
    return false;
  }
}

/** Data a scheduled renewal rewrites from public sources; it changes no runtime or stack shape. */
const allowanceSeed = "src/pool/allowances/seed.json";

export function architectureChangeErrors(
  changed: readonly string[],
  present: ReadonlySet<string>,
  constraints: ReadonlyMap<string, string>,
) {
  const errors: string[] = [];
  const boundary = changed.some(
    (file) =>
      file !== allowanceSeed &&
      /^(?:src\/|packages\/|containers\/|alchemy\.run\.ts$|upstream\.json$|patches\/)/.test(file),
  );
  if (boundary && !changed.some((file) => /^architecture\/.+\.(?:c4|likec4|md)$/.test(file)))
    errors.push("Runtime or stack changes must update architecture in the same PR");
  const changedCarries = new Set(
    changed.flatMap((file) => {
      const match = carryPath.exec(file);
      return match ? [match[1]!] : [];
    }),
  );
  // Unchanged legacy prose stays grandfathered. Every existing or removed carry file remains governed.
  const governed = new Set([
    ...changedCarries,
    ...[...present, ...changed].flatMap((file) => {
      const match = constraintPath.exec(file);
      return match ? [match[1]!] : [];
    }),
  ]);
  for (const stem of governed) {
    const constraint = `architecture/model/carries/${stem}.c4`;
    const active =
      present.has(`patches/${stem}.patch`) ||
      present.has(`patches/${stem}.json`) ||
      present.has(`containers/pool/patches/${stem}.patch`);
    if (!active) {
      if (present.has(constraint))
        errors.push(`${stem}: remove ${constraint} when retiring the carry`);
      continue;
    }
    if (!present.has(constraint)) {
      errors.push(`${stem}: active carry requires ${constraint}`);
      continue;
    }
    if (changedCarries.has(stem) && !changed.includes(constraint))
      errors.push(`${stem}: update ${constraint} with this carry's durable constraint`);
    if (!hasConstraint(constraints.get(constraint) ?? ""))
      errors.push(
        `${constraint}: expected one model extension with non-empty constraint metadata as a JSON string`,
      );
  }
  return errors;
}

const metadataSnapshot = /^src\/catalog\/[^/]+\.oauth-metadata\.json$/;
const reviewRegistry = "src/catalog/oauth-reviews.json";
const pinLine = /^[+-]\s*"metadataSha256": "[a-f0-9]{64}",?$/;

/**
 * A reviewed OAuth metadata re-pin moves only snapshots and their digests. The runtime ignores the
 * digests and reads a snapshot only for a whole-list connection's scopes, which its catalog test
 * requires to change together with the requested scopes, so the drift job's re-pin needs no architecture change.
 */
export function withoutMetadataRepins(changed: readonly string[], registryDiff: string) {
  const content = registryDiff
    .split("\n")
    .filter((line) => /^[+-]/.test(line) && !/^(?:\+\+\+|---)(?: |$)/.test(line));
  // A diff without content lines can't prove a pin-only change, so it keeps the rule.
  const digestsOnly = content.length > 0 && content.every((line) => pinLine.test(line));
  return changed.filter(
    (file) => !metadataSnapshot.test(file) && !(file === reviewRegistry && digestsOnly),
  );
}

const readKindPins = "src/catalog/read-kinds.json";
const inputPinLine = /^[+-]\s*"inputSha256": "[a-f0-9]{64}",?$/;

/**
 * A reviewed read re-pin moves only input hashes. No runtime code reads these pins: only the
 * fast-lane check compares them with each vendor's document, so swapping one hash for another
 * changes no runtime shape. Adding or removing a read, or changing its method, path, tags, source
 * or OpenAPI version, changes what the check holds to be a read and keeps the rule.
 */
export function withoutReadKindRepins(changed: readonly string[], pinsDiff: string) {
  const content = pinsDiff
    .split("\n")
    .filter((line) => /^[+-]/.test(line) && !/^(?:\+\+\+|---)(?: |$)/.test(line));
  const removed = content.filter((line) => line.startsWith("-")).length;
  const added = content.length - removed;
  // A diff without content lines can't prove a hash-only change, so it keeps the rule.
  const hashesOnly =
    content.length > 0 && removed === added && content.every((line) => inputPinLine.test(line));
  return hashesOnly && false ? changed : changed.filter((file) => file !== readKindPins);
}

export function repositoryArchitectureErrors(root: string, base: string | undefined) {
  if (!base) return [];
  if (!/^[a-f0-9]{40}$/.test(base)) throw new Error("Invalid architecture comparison commit");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim().split("\n");
  const diffOf = (file: string) =>
    git(
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-renames",
      "--unified=0",
      `${base}...HEAD`,
      "--",
      file,
    ).join("\n");
  const changed = withoutReadKindRepins(
    withoutMetadataRepins(
      git("diff", "--no-renames", "--name-only", `${base}...HEAD`),
      diffOf(reviewRegistry),
    ),
    diffOf(readKindPins),
  );
  const present = new Set(git("ls-files"));
  const constraints = new Map(
    [...present]
      .filter((file) => constraintPath.test(file))
      .map((file) => [file, readFileSync(join(root, file), "utf8")]),
  );
  return architectureChangeErrors(changed, present, constraints);
}
