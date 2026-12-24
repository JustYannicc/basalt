import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addressClass, agentCommand, agentFact, interfaceKind, parseAgentPaths } from "./agent.ts";

test("addresses become classes: any, loopback, link-local, private or public", () => {
  for (const [address, expected] of [
    ["0.0.0.0", "any"],
    ["*", "any"],
    ["[::]", "any"],
    ["127.0.0.1", "loopback"],
    ["::1", "loopback"],
    ["169.254.1.1", "link-local"],
    ["fe80::1%wg0", "link-local"],
    ["10.0.0.2", "private"],
    ["172.20.0.1", "private"],
    ["192.168.1.1", "private"],
    ["100.64.0.9", "private"],
    ["fd7a:115c:a1e0::1", "private"],
    ["::ffff:10.1.2.3", "private"],
    ["192.0.2.10", "public"],
    ["2001:db8::1", "public"],
    ["::ffff:198.51.100.7", "public"],
    ["not an address", "unknown"],
  ] as const)
    assert.equal(addressClass(address), expected, address);
});

test("the agent's listener and its connections are read by interface and source class", () => {
  const stdout = [
    "--- listening",
    "0.0.0.0:8911",
    "[::]:8911",
    "--- connected",
    "wg0 10.200.0.1",
    "wg0 10.200.0.1",
    "eth0 192.0.2.10",
    "veth1a2b3c4 198.51.100.7",
    "",
  ].join("\n");
  const paths = parseAgentPaths(stdout);
  assert.deepEqual(paths, {
    listening: ["any", "any"],
    connections: [
      { via: "wg0", source: "private" },
      { via: "wg0", source: "private" },
      { via: "uplink", source: "public" },
      { via: "other", source: "public" },
    ],
  });
  const fact = agentFact(paths);
  assert.deepEqual(fact, {
    fact: "the provider agent's paths",
    read: true,
    listening: ["any"],
    connections: [
      { via: "wg0", source: "private", count: 2 },
      { via: "uplink", source: "public", count: 1 },
      { via: "other", source: "public", count: 1 },
    ],
  });
  // The run's log is public: no address reaches the fact.
  assert.doesNotMatch(JSON.stringify(fact), /\d+\.\d+\.\d+\.\d+|::/u);
});

test("an answer the run can't read is reported as unread, never as no connections", () => {
  assert.equal(parseAgentPaths("ss: command not found"), undefined);
  assert.deepEqual(agentFact(undefined), { fact: "the provider agent's paths", read: false });
});

test("the read asks only for the agent's port, and prints no address of its own", () => {
  assert.match(agentCommand, /ss -Hltn '\( sport = :8911 \)'/u);
  assert.match(agentCommand, /ss -Htn state established '\( sport = :8911 \)'/u);
  assert.doesNotMatch(agentCommand, /\d+\.\d+\.\d+\.\d+/u);
});

test("interface names reach the log only as a closed set of kinds", () => {
  for (const [name, kind] of [
    ["lo", "lo"],
    ["wg0", "wg0"],
    ["docker0", "docker0"],
    ["rs-exit0", "rs-exit0"],
    ["eth0", "uplink"],
    ["ens5", "uplink"],
    ["enp0s3", "uplink"],
    ["veth1a2b3c4", "other"],
    ["br-0123456789ab", "other"],
    ["unknown", "unknown"],
    ["unknown0", "other"],
  ] as const)
    assert.equal(interfaceKind(name), kind, name);
});

const ssStandIns = {
  answers: [
    'case "$*" in',
    "  *-Hltn*) echo 'LISTEN 0 4096 *:8911 *:*' ;;",
    "  *established*) echo '0 0 [::ffff:192.0.2.5]:8911 [::ffff:10.200.0.1]:40000' ;;",
    "esac",
  ].join("\n"),
  fails: "echo 'ss: broken' >&2; exit 1",
  connectionsFail: [
    'case "$*" in',
    "  *established*) echo 'ss: broken' >&2; exit 1 ;;",
    "  *) echo 'LISTEN 0 4096 *:8911 *:*' ;;",
    "esac",
  ].join("\n"),
  silent: "exit 0",
};

// Which shell Boat's command API uses isn't documented, so every shell present here runs it.
const shells = ["sh", "dash", "bash"].filter(
  (shell) => spawnSync(shell, ["-c", "true"]).status === 0,
);

/** Runs the real command in a shell whose `ss` and `ip` are stand-ins. */
function runAgentCommand(ss: keyof typeof ssStandIns, shell: string) {
  const dir = mkdtempSync(join(tmpdir(), "route-scratch-agent-"));
  try {
    const script = (name: string, body: string) => {
      writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(dir, name), 0o755);
    };
    script("ss", ssStandIns[ss]);
    // Only the plain IPv4 is routed through the tunnel; the mapped form would be the IPv6 table.
    script(
      "ip",
      'if [ "$3" = "10.200.0.1" ]; then echo "10.200.0.1 dev wg0 src 10.200.0.2"; else echo "$3 dev eth9"; fi',
    );
    return spawnSync(shell, ["-c", agentCommand], {
      encoding: "utf8",
      env: { PATH: `${dir}:/usr/bin:/bin` },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a failing ss fails the whole read, rather than reading as no connections", () => {
  for (const shell of shells)
    for (const ss of ["fails", "connectionsFail"] as const) {
      const failed = runAgentCommand(ss, shell);
      assert.notEqual(failed.status, 0, `${shell} ${ss}`);
      assert.doesNotMatch(failed.stdout, /--- listening/u, `${shell} ${ss}`);
    }
});

test("an ss that answers with nothing reads as no connections", () => {
  for (const shell of shells) {
    const read = runAgentCommand("silent", shell);
    assert.equal(read.status, 0, `${shell}: ${read.stderr}`);
    assert.deepEqual(parseAgentPaths(read.stdout), { listening: [], connections: [] }, shell);
  }
});

test("a dual-stack listener's IPv4 peer is routed as plain IPv4, through the tunnel", () => {
  for (const shell of shells) {
    const read = runAgentCommand("answers", shell);
    assert.equal(read.status, 0, `${shell}: ${read.stderr}`);
    assert.deepEqual(
      parseAgentPaths(read.stdout),
      { listening: ["any"], connections: [{ via: "wg0", source: "private" }] },
      shell,
    );
  }
});
