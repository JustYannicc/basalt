import assert from "node:assert/strict";
import { test } from "node:test";
import { addressClass, agentCommand, agentFact, parseAgentPaths } from "./agent.ts";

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
    "weird/name 198.51.100.7",
    "",
  ].join("\n");
  const paths = parseAgentPaths(stdout);
  assert.deepEqual(paths, {
    listening: ["any", "any"],
    connections: [
      { via: "wg0", source: "private" },
      { via: "wg0", source: "private" },
      { via: "eth0", source: "public" },
      { via: "unknown", source: "public" },
    ],
  });
  const fact = agentFact(paths);
  assert.deepEqual(fact, {
    fact: "the provider agent's paths",
    read: true,
    listening: ["any"],
    connections: [
      { via: "wg0", source: "private", count: 2 },
      { via: "eth0", source: "public", count: 1 },
      { via: "unknown", source: "public", count: 1 },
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
