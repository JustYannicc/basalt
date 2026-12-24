/**
 * What the machine lets in from outside, read back from the machine itself. Its network policy is
 * open inbound (the gateway's containers come from no known address), so its own firewall is the
 * only filter: the run reads it back before the control server starts and before the gateway
 * first reaches the machine, and again once the exit node runs, and stops on anything else.
 *
 * nftables drops a packet that any base chain on its hook drops, so the run's drop-policy input
 * chain alone decides what reaches the machine's own services. Docker's published ports are
 * forwarded past that chain, so they are read apart.
 */
import { boatAgentPort, exitWireGuardPort } from "./setup.ts";

export interface FirewallView {
  /** The run's input chain, one rule per entry, as nft prints it. */
  readonly chain: readonly string[];
  /** Boat's own WireGuard listen port, which the setup keeps open for Boat's tunnel. */
  readonly boatTunnelPort: number | undefined;
  /** Every host port Docker publishes, as `<port>/<protocol>`. */
  readonly published: readonly string[];
}

export const firewallCommand = `set -eu
echo '--- chain'
sudo nft list chain inet route_scratch input
echo '--- tunnel'
sudo wg show wg0 listen-port 2>/dev/null || true
echo '--- published'
docker ps --format '{{.Ports}}'`;

export function parseFirewall(stdout: string): FirewallView | undefined {
  const parts = /^--- chain\n([\s\S]*?)^--- tunnel\n([\s\S]*?)^--- published\n?([\s\S]*)$/mu.exec(
    stdout,
  );
  if (!parts) return undefined;
  const chain = parts[1]!
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && line !== "}" && !/^(?:table|chain) .*\{$/u.test(line));
  const tunnel = /^\d{1,5}$/u.exec(parts[2]!.trim())?.[0];
  // Every mapping Docker prints with "->" is a published port. One this can't read as a single
  // port (a range such as `5000-5001->5000-5001/tcp`) makes the whole view unreadable, so the
  // run refuses the machine rather than miss an opening.
  const published: string[] = [];
  for (const mapping of parts[3]!.split(/[,\s]+/u).filter((entry) => entry.includes("->"))) {
    const single = /:(\d{1,5})->\d{1,5}\/(tcp|udp)$/u.exec(mapping);
    if (!single) return undefined;
    published.push(`${single[1]}/${single[2]}`);
  }
  return {
    chain,
    boatTunnelPort: tunnel === undefined ? undefined : Number(tunnel),
    published: [...new Set(published)],
  };
}

const ports = (text: string) =>
  text
    .replace(/[{}]/gu, "")
    .split(",")
    .map((port) => port.trim())
    .filter(Boolean);

/**
 * Whether the machine lets in only the control server (443/tcp), STUN (3478/udp), the exit's
 * WireGuard port, the echo and Boat's own agent and tunnel, with every other packet dropped.
 * Before the exit runs Docker publishes nothing; after, only the exit's WireGuard port.
 */
export function admitsOnly(
  view: FirewallView,
  options: { readonly echoPort: number; readonly exitRunning: boolean },
) {
  const allowed = new Set([
    `${boatAgentPort}/tcp`,
    "443/tcp",
    `${options.echoPort}/tcp`,
    "3478/udp",
    `${exitWireGuardPort}/udp`,
    ...(view.boatTunnelPort === undefined ? [] : [`${view.boatTunnelPort}/udp`]),
  ]);
  let dropsByDefault = false;
  for (const rule of view.chain) {
    if (/^type filter hook input priority (?:filter|0); policy drop;$/u.test(rule)) {
      dropsByDefault = true;
      continue;
    }
    // What the setup admits besides ports: loopback, replies, IPv6 neighbour discovery and the
    // DHCP clients. Anything that only drops narrows the set further.
    if (
      rule === 'iif "lo" accept' ||
      /^ct state (?:established,related|\{ established, related \}) accept$/u.test(rule) ||
      (/^icmpv6 type .* accept$/u.test(rule) && !rule.includes("echo-request")) ||
      rule === "udp sport 67 udp dport 68 accept" ||
      rule === "ip6 saddr fe80::/10 ip6 daddr fe80::/10 udp sport 547 udp dport 546 accept" ||
      / (?:drop|reject)$/u.test(rule)
    )
      continue;
    const opened = /^(tcp|udp) dport (\d{1,5}|\{ [\d, ]+ \}) accept$/u.exec(rule);
    if (!opened) return false;
    for (const port of ports(opened[2]!)) if (!allowed.has(`${port}/${opened[1]}`)) return false;
  }
  const published = options.exitRunning ? [`${exitWireGuardPort}/udp`] : [];
  return (
    dropsByDefault &&
    view.published.length === published.length &&
    view.published.every((port) => published.includes(port))
  );
}
