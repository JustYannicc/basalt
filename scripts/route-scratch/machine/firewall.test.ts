import assert from "node:assert/strict";
import { test } from "node:test";
import { admitsOnly, parseFirewall } from "./firewall.ts";

const echoPort = 61443;

/** What the machine prints for the run's chain, as nft lists it after the setup script. */
function machineOutput(options: { extraRule?: string; policy?: string; published?: string } = {}) {
  return [
    "--- chain",
    "table inet route_scratch {",
    "\tchain input {",
    `\t\ttype filter hook input priority filter; policy ${options.policy ?? "drop"};`,
    '\t\tiif "lo" accept',
    "\t\tct state established,related accept",
    "\t\tct state invalid drop",
    "\t\ticmpv6 type { destination-unreachable, packet-too-big, time-exceeded, parameter-problem, nd-router-advert, nd-neighbor-solicit, nd-neighbor-advert } accept",
    "\t\tudp sport 67 udp dport 68 accept",
    "\t\tip6 saddr fe80::/10 ip6 daddr fe80::/10 udp sport 547 udp dport 546 accept",
    "\t\ttcp dport 8911 accept",
    `\t\ttcp dport { 443, ${echoPort} } accept`,
    "\t\tudp dport { 3478, 41641 } accept",
    "\t\tudp dport 51820 accept",
    ...(options.extraRule ? [`\t\t${options.extraRule}`] : []),
    "\t}",
    "}",
    "--- tunnel",
    "51820",
    "--- published",
    options.published ?? "",
    "",
  ].join("\n");
}

const view = (options?: Parameters<typeof machineOutput>[0]) => {
  const parsed = parseFirewall(machineOutput(options));
  assert.ok(parsed);
  return parsed;
};

test("the setup's own chain lets in only the control server, STUN, the exit's WireGuard port, the echo and Boat's own ports", () => {
  assert.equal(admitsOnly(view(), { echoPort, exitRunning: false }), true);
  assert.equal(view().boatTunnelPort, 51820);
});

test("any other open port, or a chain that doesn't drop by default, refuses the machine", () => {
  for (const extraRule of [
    "tcp dport 22 accept",
    "tcp dport { 443, 8080 } accept",
    "udp dport 53 accept",
    "ip saddr 192.0.2.0/24 accept",
    "accept",
  ])
    assert.equal(
      admitsOnly(view({ extraRule }), { echoPort, exitRunning: false }),
      false,
      extraRule,
    );
  assert.equal(admitsOnly(view({ policy: "accept" }), { echoPort, exitRunning: false }), false);
  // A rule that only drops narrows the set, so it is fine.
  assert.equal(
    admitsOnly(view({ extraRule: "tcp dport 25 drop" }), { echoPort, exitRunning: false }),
    true,
  );
});

test("Docker publishes nothing before the exit runs, and only the exit's WireGuard port after", () => {
  const exit = "0.0.0.0:41641->41641/udp, [::]:41641->41641/udp";
  assert.equal(admitsOnly(view({ published: exit }), { echoPort, exitRunning: true }), true);
  assert.equal(admitsOnly(view({ published: exit }), { echoPort, exitRunning: false }), false);
  assert.equal(
    admitsOnly(view(), { echoPort, exitRunning: true }),
    false,
    "the exit's port is missing",
  );
  assert.equal(
    admitsOnly(view({ published: `${exit}\n0.0.0.0:8080->80/tcp` }), {
      echoPort,
      exitRunning: true,
    }),
    false,
  );
});

test("output the run can't read is no view at all", () => {
  assert.equal(parseFirewall("Error: No such file or directory"), undefined);
  assert.equal(parseFirewall(""), undefined);
});

test("a published port range, or any mapping it can't read as one port, makes the view unreadable", () => {
  for (const published of [
    "0.0.0.0:5000-5001->5000-5001/tcp",
    "0.0.0.0:41641->41641/udp, [::]:5000-5001->5000-5001/udp",
    "0.0.0.0:41641->41641/sctp",
  ])
    assert.equal(parseFirewall(machineOutput({ published })), undefined, published);
  // A port a container only exposes, with nothing published, is no opening.
  const exposed = parseFirewall(machineOutput({ published: "8080/tcp" }));
  assert.deepEqual(exposed?.published, []);
});

test("a DHCPv6 answer is let in only from the link, never from any source", () => {
  const open = view({ extraRule: "udp sport 547 udp dport 546 accept" });
  assert.equal(admitsOnly(open, { echoPort, exitRunning: false }), false);
});
