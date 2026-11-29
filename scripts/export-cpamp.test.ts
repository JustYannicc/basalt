import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const source = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const noSshCall = /ENOENT/;

/**
 * A store like the old system's, a stand-in `ssh` that runs the reader here with every SQL
 * statement it sends traced, and a disk check that sees room: the exporter itself is unchanged.
 */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "basalt-cpamp-export-"));
  const database = join(dir, "store.sqlite");
  const trace = join(dir, "statements.log");
  const python = (script: string) => {
    const result = spawnSync("python3", ["-", database], { input: script, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  python(`import sqlite3,sys
c=sqlite3.connect(sys.argv[1])
c.execute('CREATE TABLE usage_events(id INTEGER PRIMARY KEY,event_hash TEXT,timestamp TEXT,provider TEXT,model TEXT,endpoint TEXT,service_tier TEXT,request_id TEXT,auth_index TEXT,api_key_hash TEXT,input_tokens INTEGER,output_tokens INTEGER,cache_read_tokens INTEGER,cache_creation_tokens INTEGER,reasoning_tokens INTEGER,total_tokens INTEGER,latency_ms INTEGER,failed INTEGER,fail_status_code INTEGER,generate INTEGER,raw_json TEXT)')
for n in range(1,202):
 c.execute('INSERT INTO usage_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',(n,format(n,'064x'),'2026-01-01T00:00:00.000000001Z','fixture','fixture','/v1/responses',None,'private-request','private-account','private-key',100,10,None,0,3,110,200,0,0,1,'private-payload'))
c.commit()
c.close()
`);
  const bootstrap = join(dir, "reader-bootstrap.py");
  writeFileSync(
    bootstrap,
    `import os, sqlite3, sys
log = open(os.environ['STATEMENT_TRACE'], 'a')
real = sqlite3.connect
def connect(*args, **kwargs):
    connection = real(*args, **kwargs)
    connection.set_trace_callback(lambda statement: (log.write(' '.join(statement.split()) + '\\n'), log.flush()))
    return connection
sqlite3.connect = connect
code = sys.stdin.read()
sys.argv = ['reader'] + sys.argv[1:]
exec(compile(code, 'reader', 'exec'), {'__name__': '__main__'})
`,
  );
  const bin = join(dir, "bin");
  spawnSync("mkdir", [bin]);
  const ssh = join(bin, "ssh");
  writeFileSync(
    ssh,
    `#!/usr/bin/env python3
import os, shlex, sys
command = shlex.split(sys.argv[-1])
print('call', file=open(os.environ['STATEMENT_TRACE'] + '.ssh', 'a'))
assert command[:6] == ['sudo', '-n', 'python3', '-I', '-B', '-'], command
assert sys.argv[-3] == '--', sys.argv
os.execvp('python3', ['python3', os.environ['READER_BOOTSTRAP']] + command[6:])
`,
  );
  chmodSync(ssh, 0o755);
  const exporter = join(dir, "export-bootstrap.py");
  writeFileSync(
    exporter,
    `import runpy, shutil, sys
shutil.disk_usage = lambda path: shutil._ntuple_diskusage(1 << 50, 0, 1 << 50)
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name='__main__')
`,
  );
  const run = (output: string, extra: string[]) =>
    spawnSync(
      "python3",
      [
        exporter,
        "scripts/export-cpamp.py",
        "--host",
        "fixture-host",
        "--database",
        database,
        "--source",
        source,
        "--output",
        join(dir, output),
        "--interval",
        "1",
        ...extra,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          READER_BOOTSTRAP: bootstrap,
          STATEMENT_TRACE: trace,
        },
      },
    );
  const exported = (output: string) =>
    readdirSync(join(dir, output))
      .filter((name) => /^\d{6}\.jsonl$/.test(name))
      .flatMap((name) =>
        readFileSync(join(dir, output, name), "utf8")
          .trim()
          .split("\n")
          .map((line) => Number(JSON.parse(line).source_id)),
      );
  const header = (output: string) =>
    JSON.parse(readFileSync(join(dir, output, "pages.jsonl"), "utf8").split("\n")[0]!);
  const storeHash = () => createHash("sha256").update(readFileSync(database)).digest("hex");
  return { dir, database, trace, python, run, exported, header, storeHash };
}

test("a gap export starts after the earlier watermark, pins the highest id once, and resumes on the pin", () => {
  const f = fixture();
  try {
    const before = f.storeHash();
    const first = f.run("gap", ["--after", "150", "--upper", "now"]);
    assert.equal(first.status, 0, first.stderr);
    // The run that pins the watermark changed nothing in the store.
    assert.equal(f.storeHash(), before);
    assert.deepEqual(
      f.exported("gap"),
      Array.from({ length: 51 }, (_, index) => 151 + index),
    );
    assert.deepEqual(f.header("gap"), {
      version: 1,
      host: "fixture-host",
      database: f.database,
      source,
      upper: "201",
      maxRows: 50000,
      after: "150",
      upperPinned: "now",
    });
    const summary = JSON.parse(first.stdout.trim().split("\n").at(-1)!);
    assert.equal(summary.complete, true);
    assert.equal(summary.rows, 51);
    assert.equal(summary.after, "150");
    assert.doesNotMatch(first.stdout, /private-/);

    // A newer event after the pin is not taken by a resume or a verify: the pin holds.
    f.python(
      "import sqlite3,sys\nc=sqlite3.connect(sys.argv[1])\nc.execute('INSERT INTO usage_events(id,event_hash) VALUES(202,?)',(format(202,'064x'),))\nc.commit()\nc.close()\n",
    );
    const grown = f.storeHash();
    const resumed = f.run("gap", ["--after", "150", "--upper", "now"]);
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(JSON.parse(resumed.stdout.trim().split("\n").at(-1)!).through, "201");
    const verified = f.run("gap", ["--after", "150", "--upper", "now", "--verify-only"]);
    assert.equal(verified.status, 0, verified.stderr);
    assert.deepEqual(
      f.exported("gap"),
      Array.from({ length: 51 }, (_, index) => 151 + index),
    );

    // The reader never changed the store, and sent nothing but reads.
    assert.notEqual(before, grown);
    assert.equal(f.storeHash(), grown);
    const statements = readFileSync(f.trace, "utf8").trim().split("\n");
    // The watermark is read once in three runs: the pin, never again on resume or verify.
    assert.equal(
      statements.filter((statement) => statement.startsWith("SELECT max(id)")).length,
      1,
    );
    const controls = new Set([
      "PRAGMA query_only=ON",
      "PRAGMA trusted_schema=OFF",
      "BEGIN",
      "ROLLBACK",
    ]);
    assert.deepEqual(
      statements.filter(
        (statement) => !statement.startsWith("SELECT ") && !controls.has(statement),
      ),
      [],
    );
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("an export from the start keeps the first export's receipt shape", () => {
  const f = fixture();
  try {
    const result = f.run("full", ["--upper", "201"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.exported("full").length, 201);
    assert.deepEqual(Object.keys(f.header("full")), [
      "version",
      "host",
      "database",
      "source",
      "upper",
      "maxRows",
    ]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a watermark that is not a whole number or 'now', or one below the start, is refused", () => {
  const f = fixture();
  try {
    // Refused on the operator's side, before anything reaches the host.
    for (const [output, extra, message] of [
      ["word", ["--upper", "latest"], "The watermark is a whole number or 'now'"],
      ["negative", ["--upper", "-1"], "The watermark is a whole number or 'now'"],
      ["unicode", ["--upper", "２０１"], "The watermark is a whole number or 'now'"],
      ["huge", ["--upper", "9223372036854775808"], "The watermark is a whole number or 'now'"],
      ["before", ["--after", "-1", "--upper", "201"], "Invalid bounded export parameters"],
    ] as const) {
      const result = f.run(output, [...extra]);
      assert.notEqual(result.status, 0, output);
      assert.match(result.stderr, new RegExp(message), output);
    }
    assert.throws(() => readFileSync(`${f.trace}.ssh`), noSshCall);
    // One below the start needs the pinned watermark first: one read, then the refusal.
    const below = f.run("below", ["--after", "300", "--upper", "now"]);
    assert.notEqual(below.status, 0);
    assert.match(below.stderr, /The watermark is below the start/);
    assert.equal(readFileSync(`${f.trace}.ssh`, "utf8"), "call\n");
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});
