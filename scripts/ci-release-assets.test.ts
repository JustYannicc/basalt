import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkRuntimeEnvironment,
  omitReleaseLifecycles,
  omitsReleaseDownloads,
  releaseOnlyDependencies,
} from "./ci/dependency-lifecycles.ts";
import { desktopAssetKey, electronBuilderConfig } from "./ci/desktop-release-assets.ts";
import { installUpstreamDependencies } from "./upstream-dependencies.ts";

test("an opted-in preparation and the default reuse only their own dependency generations", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "basalt-release-policy-"));
  const names = ["BASALT_UPSTREAM_CACHE", "BASALT_CI_OMIT_RELEASE_DOWNLOADS"];
  const previous = names.map((name) => process.env[name]);
  try {
    const releaseRoot = join(fixture, "release"),
      checkRoot = join(fixture, "check");
    mkdirSync(releaseRoot);
    mkdirSync(checkRoot);
    writeFileSync(join(releaseRoot, "bunfig.toml"), '[install]\nlinker = "isolated"\n');
    writeFileSync(
      join(releaseRoot, "package.json"),
      JSON.stringify({ name: "policy-fixture", dependencies: { "is-number": "7.0.0" } }),
    );
    execFileSync("bun", ["install", "--ignore-scripts"], { cwd: releaseRoot, stdio: "pipe" });
    for (const file of ["bunfig.toml", "package.json", "bun.lock"])
      cpSync(join(releaseRoot, file), join(checkRoot, file));
    process.env.BASALT_UPSTREAM_CACHE = join(fixture, "cache");
    const prepare = async (root: string, omit: boolean, cacheHitOnly = false) => {
      process.env.BASALT_CI_OMIT_RELEASE_DOWNLOADS = String(omit);
      return installUpstreamDependencies(root, "fixture-pin", cacheHitOnly);
    };
    const release = await prepare(releaseRoot, false),
      check = await prepare(checkRoot, true);
    assert.notEqual(check.key, release.key);
    assert.notEqual(check.store, release.store);
    assert.equal(existsSync(release.store), true);
    assert.equal(existsSync(check.store), true);
    assert.deepEqual(await prepare(releaseRoot, false, true), release);
    assert.deepEqual(await prepare(checkRoot, true, true), check);
  } finally {
    for (const [index, name] of names.entries()) {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    }
    const writable = (directory: string) => {
      chmodSync(directory, 0o755);
      for (const child of readdirSync(directory, { withFileTypes: true }))
        if (child.isDirectory()) writable(join(directory, child.name));
    };
    writable(fixture);
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("cold Check installs omit only unused release lifecycles with a frozen lockfile", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "basalt-release-lifecycles-"));
  try {
    const source = join(fixture, "source"),
      cold = join(fixture, "cold");
    mkdirSync(source);
    mkdirSync(cold);
    writeFileSync(
      join(source, "package.json"),
      JSON.stringify({
        name: "release-lifecycle-fixture",
        dependencies: { dugite: "3.2.3", electron: "44.4.2", esbuild: "0.28.2" },
        trustedDependencies: ["dugite", "electron", "esbuild"],
      }),
    );
    execFileSync("bun", ["install", "--ignore-scripts"], { cwd: source, stdio: "pipe" });
    for (const file of ["package.json", "bun.lock"]) cpSync(join(source, file), join(cold, file));
    omitReleaseLifecycles(cold);
    const lock = readFileSync(join(cold, "bun.lock"), "utf8");
    execFileSync("bun", ["install", "--frozen-lockfile"], { cwd: cold, stdio: "pipe" });
    assert.equal(readFileSync(join(cold, "bun.lock"), "utf8"), lock);
    const require = createRequire(join(cold, "package.json"));
    assert.equal(existsSync(join(require.resolve("dugite/package.json"), "../git/bin/git")), false);
    assert.equal(existsSync(join(require.resolve("electron/package.json"), "../dist")), false);
    await assert.rejects(
      require("dugite").exec(["--version"], cold),
      /ENOENT|not found|Unable to find/,
    );
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          ["-e", 'require("node:child_process").execFileSync(require("electron"), ["--version"])'],
          {
            cwd: cold,
            env: { ...process.env, ...checkRuntimeEnvironment(cold) },
            stdio: "pipe",
          },
        ),
      /ENOENT/,
    );
    assert.equal(
      require("esbuild").transformSync("let value: number = 1", { loader: "ts" }).code,
      "let value = 1;\n",
    );
    assert.deepEqual(
      JSON.parse(readFileSync(join(cold, "package.json"), "utf8")).trustedDependencies,
      ["esbuild"],
    );
    assert.deepEqual(
      JSON.parse(readFileSync(join(source, "package.json"), "utf8")).trustedDependencies,
      ["dugite", "electron", "esbuild"],
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("desktop asset versions survive unrelated dependency changes and separate platforms", () => {
  const lock = readFileSync(new URL("../clients/desktop/bun.lock", import.meta.url), "utf8");
  const key = desktopAssetKey(lock, "linux-x64");
  assert.equal(desktopAssetKey(lock.replaceAll("react@19.2.6", "react@19.2.7"), "linux-x64"), key);
  assert.notEqual(
    desktopAssetKey(lock.replaceAll("electron@44.4.5", "electron@44.4.6"), "linux-x64"),
    key,
  );
  assert.notEqual(
    desktopAssetKey(
      lock.replaceAll("app-builder-lib@26.15.6", "app-builder-lib@26.15.7"),
      "linux-x64",
    ),
    key,
  );
  assert.notEqual(desktopAssetKey(lock, "win32-x64"), key);
  assert.throws(() => desktopAssetKey("{}", "linux-x64"), /locked electron version/);
});

test("preparation omits the release runtimes unless a run opts in with false", () => {
  const previous = process.env.BASALT_CI_OMIT_RELEASE_DOWNLOADS;
  try {
    for (const [value, omits] of [
      [undefined, true],
      ["true", true],
      ["", true],
      ["false", false],
    ] as const) {
      if (value === undefined) delete process.env.BASALT_CI_OMIT_RELEASE_DOWNLOADS;
      else process.env.BASALT_CI_OMIT_RELEASE_DOWNLOADS = value;
      assert.equal(omitsReleaseDownloads(), omits, String(value));
    }
    // A misspelt opt-in must not silently omit.
    for (const value of ["0", "FALSE", "no"]) {
      process.env.BASALT_CI_OMIT_RELEASE_DOWNLOADS = value;
      assert.throws(omitsReleaseDownloads, /must be true or false/, value);
    }
  } finally {
    if (previous === undefined) delete process.env.BASALT_CI_OMIT_RELEASE_DOWNLOADS;
    else process.env.BASALT_CI_OMIT_RELEASE_DOWNLOADS = previous;
  }
});

test("a misspelt download flag stops preparation before it touches the tree", () => {
  const fixture = mkdtempSync(join(tmpdir(), "basalt-release-flag-"));
  try {
    // No upstream.json or patches: a check placed any later fails on those instead.
    mkdirSync(join(fixture, ".upstream"));
    writeFileSync(join(fixture, ".upstream/kept"), "prepared earlier");
    const result = spawnSync(
      process.execPath,
      [new URL("./prepare-upstream.ts", import.meta.url).pathname, "--root", fixture],
      { env: { ...process.env, BASALT_CI_OMIT_RELEASE_DOWNLOADS: "0" }, encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /BASALT_CI_OMIT_RELEASE_DOWNLOADS must be true or false/);
    assert.deepEqual(readdirSync(join(fixture, ".upstream")), ["kept"]);
    assert.equal(readFileSync(join(fixture, ".upstream/kept"), "utf8"), "prepared earlier");
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("no workflow that prepares the upstream tree installs or runs the omitted runtimes", () => {
  const { parse } = createRequire(new URL("./architecture/package.json", import.meta.url))("yaml");
  const releaseRuntimeCommand =
    /(?:scripts\/releases\/|apps\/local\/desktop\/|\bdugite\b|bun run releases?:|bun run desktop:|bunx electron|electron\/cli\.js|e2e:desktop)/;
  type Job = { steps?: Step[] };
  const prepares = (step: Step) =>
    /\bprepare:upstream\b/.test(step.run ?? "") ||
    (step.uses === "./.github/actions/setup-browser" &&
      String(step.with?.["prepare-upstream"]) === "true");
  const checkJob = (steps: Step[], id: string) => {
    for (const step of steps) assert.doesNotMatch(step.run ?? "", releaseRuntimeCommand, id);
  };
  const directory = new URL("../.github/workflows/", import.meta.url);
  let preparingJobs = 0;
  for (const name of readdirSync(directory).filter((file) => /\.ya?ml$/.test(file))) {
    const source = readFileSync(new URL(name, directory), "utf8");
    // The default lives in code; a workflow setting the flag would make its own copy of it.
    assert.doesNotMatch(source, /BASALT_CI_OMIT_RELEASE_DOWNLOADS/, name);
    const workflow = parse(source) as { jobs?: Record<string, Job> };
    for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
      if (!(job.steps ?? []).some(prepares)) continue;
      preparingJobs += 1;
      checkJob(job.steps ?? [], `${name} ${id}`);
    }
  }
  // Check, the release, production and the pool lanes all prepare; an empty scan proves nothing.
  assert.ok(preparingJobs > 40, String(preparingJobs));
  for (const action of readdirSync(new URL("../.github/actions/", import.meta.url)))
    for (const file of ["action.yml", "action.yaml"]) {
      const path = new URL(`../.github/actions/${action}/${file}`, import.meta.url);
      if (existsSync(path))
        assert.doesNotMatch(readFileSync(path, "utf8"), /BASALT_CI_OMIT_RELEASE_DOWNLOADS/, action);
    }
  for (const command of [
    "node .upstream/apps/local/desktop/scripts/launcher.mjs",
    "bun run desktop:start",
    "node scripts/releases/package.ts",
    'node -e \'require("dugite").exec(["--version"], ".")\'',
  ])
    assert.throws(() => checkJob([{ run: command }], "native-runtime-regression"));
  const upstream = new URL("../.upstream/", import.meta.url);
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: upstream, encoding: "utf8" },
  )
    .split("\0")
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file));
  const references = files.filter(
    (file) =>
      existsSync(new URL(file, upstream)) &&
      /(?:from\s+["']dugite["']|require\(["']dugite["']\))/.test(
        readFileSync(new URL(file, upstream), "utf8"),
      ),
  );
  assert.ok(references.length);
  for (const file of references) assert.match(file, /^scripts\/releases\//);
  const electronReferences = files.filter(
    (file) =>
      existsSync(new URL(file, upstream)) &&
      /(?:from\s+["']electron["']|require\(["']electron["']\))/.test(
        readFileSync(new URL(file, upstream), "utf8"),
      ),
  );
  assert.ok(electronReferences.length);
  for (const file of electronReferences) assert.match(file, /^apps\/local\/desktop\//);
  assert.deepEqual(releaseOnlyDependencies, ["dugite", "electron"]);
});

test("the CI guard refuses release hosts for fetch, HTTP and direct socket resolution", () => {
  const guard = new URL("./ci/deny-release-downloads.cjs", import.meta.url).pathname;
  execFileSync(
    process.execPath,
    [
      "--require",
      guard,
      "--input-type=module",
      "-e",
      `
    import assert from 'node:assert/strict';
    import https from 'node:https';
    import dns from 'node:dns';
    const blocked = /Blocked GitHub release asset host/;
    await assert.rejects(fetch('https://github.com/example/releases/download/v1/asset'), blocked);
    assert.throws(() => https.get('https://release-assets.githubusercontent.com/asset'), blocked);
    assert.throws(() => dns.lookup('objects.githubusercontent.com', () => {}), blocked);
    await assert.rejects(dns.promises.lookup('github.com'), blocked);
    assert.equal(await (await fetch('data:text/plain,allowed')).text(), 'allowed');
  `,
    ],
    { stdio: "pipe" },
  );
});

const desktopManifest = new URL("../clients/desktop/package.json", import.meta.url);

test("the electron-builder config is package.json's build plus only the Electron checksums", () => {
  const fixture = mkdtempSync(join(tmpdir(), "basalt-builder-config-"));
  try {
    const checksums = { "electron-v1.0.0-linux-x64.zip": "a".repeat(64) };
    mkdirSync(join(fixture, "node_modules", "electron"), { recursive: true });
    writeFileSync(join(fixture, "package.json"), readFileSync(desktopManifest));
    writeFileSync(join(fixture, "node_modules/electron/checksums.json"), JSON.stringify(checksums));
    const { build } = JSON.parse(readFileSync(desktopManifest, "utf8"));
    // With mirrorOptions instead, ElectronFramework keeps only the mirror and drops the checksums.
    assert.deepEqual(electronBuilderConfig(createRequire(join(fixture, "package.json"))), {
      ...build,
      electronDownload: { unsafelyDisableChecksums: false, checksums },
    });
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

type Step = {
  name?: string;
  shell?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
};
const workflowSteps = (workflow: string, job: string): Step[] => {
  const { parse } = createRequire(new URL("./architecture/package.json", import.meta.url))("yaml");
  const path = new URL("../.github/workflows/" + workflow, import.meta.url);
  return parse(readFileSync(path, "utf8")).jobs[job].steps;
};

test("both Electron packaging steps package from the generated config in bash", () => {
  const config = '"$RUNNER_TEMP/electron-builder.json"';
  for (const { workflow, job, step, overrides } of [
    {
      workflow: "ci.yml",
      job: "client-desktop",
      step: "Package the unsigned development client",
      overrides: "",
    },
    {
      workflow: "clients-release.yml",
      job: "desktop",
      step: "Package the app",
      // Published builds carry the permanent identifiers; -c values merge over the --config file.
      overrides: " -c.appId=run.signalbox.client -c.productName=Signalbox",
    },
  ]) {
    const steps = workflowSteps(workflow, job);
    const packaging = steps.find((entry) => entry.name === step);
    assert.ok(packaging?.run, workflow);
    // PowerShell would split a native argument like -c.appId at its dot on Windows.
    assert.equal(packaging.shell, "bash", workflow);
    const lines = packaging.run.trim().split("\n");
    const generate = lines.indexOf(
      `node scripts/ci/desktop-release-assets.ts builder-config ${config}`,
    );
    const command = `bun run --cwd clients/desktop package:\${{ matrix.platform }} --config ${config}${overrides}`;
    const packages = lines.findIndex(
      (line) => line === command || line.startsWith(command + " 2>&1 | tee "),
    );
    assert.ok(generate >= 0 && generate < packages, workflow);
    const electronBuilderSteps = steps.filter((entry) => /\bpackage:/.test(entry.run ?? ""));
    assert.deepEqual(electronBuilderSteps, [packaging], workflow);
  }
});

test("Check's packaging fails when electron-builder fails or fetches SHASUMS256.txt", () => {
  const step = workflowSteps("ci.yml", "client-desktop").find(
    (entry) => entry.name === "Package the unsigned development client",
  );
  assert.ok(step?.run);
  const fixture = mkdtempSync(join(tmpdir(), "basalt-package-guard-"));
  try {
    const bin = join(fixture, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "node"), "#!/bin/sh\n", { mode: 0o755 });
    // DEBUG output reaches stderr, so the fake writes there.
    writeFileSync(join(bin, "bun"), '#!/bin/sh\necho "$OUTPUT" >&2\nexit "$STATUS"\n', {
      mode: 0o755,
    });
    const script = join(fixture, "package.sh");
    writeFileSync(script, step.run.replaceAll("${{ matrix.platform }}", "linux"));
    // Without pipefail from the runner, so the step must keep electron-builder's status itself.
    const packaging = (output: string, status: number) =>
      spawnSync("bash", ["--noprofile", "--norc", "-e", script], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: fixture,
          OUTPUT: output,
          STATUS: String(status),
        },
      }).status;
    assert.equal(packaging("@electron/get:index Cache hit", 0), 0);
    assert.equal(
      packaging("@electron/get:index Downloading https://mirror/v1/SHASUMS256.txt", 0),
      1,
    );
    assert.equal(packaging("build failed", 3), 3);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
