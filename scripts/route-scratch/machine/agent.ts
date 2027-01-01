/**
 * Which way the provider's management agent is reached on the machine: the address class it listens
 * on, and for each connection it holds the peer's address class and the interface the machine
 * routes its replies to that peer through. That is the return route, not proof of where the
 * connection came in: a later run that narrows the agent's port to one interface proves the
 * ingress first. The first run keeps the port as the provider ships it. Only classes, counts and
 * a closed set of interface kinds leave this module: the run's log is public.
 */
import { boatAgentPort } from "./setup.ts";

export type AddressClass = "any" | "loopback" | "link-local" | "private" | "public" | "unknown";

export interface AgentPaths {
  readonly listening: readonly AddressClass[];
  readonly connections: ReadonlyArray<{ readonly via: string; readonly source: AddressClass }>;
}

// Each ss runs alone first and exits on failure, so a missing or failing ss fails the whole read,
// never reads as "no connections", even if the caller's wrapper switches off set -e. The last field
// of a listening line is its peer (`*:*`), the one before it the local address; an established
// line's last field is its peer, whether or not ss prints a state column. A dual-stack socket
// shows IPv4 peers as ::ffff:a.b.c.d; the route is looked up for the plain IPv4, or the IPv6 table
// would answer. The `[` is escaped: some shells read an unmatched one as a bracket expression.
export const agentCommand = `set -eu
listening=$(ss -Hltn '( sport = :${boatAgentPort} )') || exit 1
connected=$(ss -Htn state established '( sport = :${boatAgentPort} )') || exit 1
echo '--- listening'
printf '%s\\n' "$listening" | awk 'NF {print $(NF-1)}'
echo '--- connected'
printf '%s\\n' "$connected" | awk 'NF {print $NF}' | while read -r peer; do
  address=\${peer%:*}; address=\${address#\\[}; address=\${address%]}
  case "$address" in ::ffff:*.*.*.*) address=\${address#::ffff:} ;; esac
  via=$(ip route get "$address" 2>/dev/null | sed -n 's/.* dev \\([^ ]*\\).*/\\1/p' | head -n 1)
  echo "\${via:-unknown} $address"
done`;

/**
 * The interfaces this machine has, by kind; any other name reads as "other", so no name that
 * could carry an identifier (a MAC or a container id) reaches the log. "unknown" is a failed route
 * lookup, kept apart from "other". "uplink" is any NIC-shaped name, not proof of the default route.
 */
export function interfaceKind(name: string) {
  if (["lo", "wg0", "docker0", "rs-exit0", "unknown"].includes(name)) return name;
  if (/^(?:eth|ens|eno|enp)\d[a-z0-9]{0,10}$/u.test(name)) return "uplink";
  return "other";
}

const octets = (text: string) => {
  const parts = text.split(".").map(Number);
  return parts.length === 4 &&
    parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
    ? (parts as [number, number, number, number])
    : undefined;
};

export function addressClass(text: string): AddressClass {
  const address = text
    .replace(/^\[|\]$/gu, "")
    .replace(/%.*$/u, "")
    .toLowerCase();
  if (address === "*" || address === "0.0.0.0" || address === "::") return "any";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/u.exec(address)?.[1];
  const v4 = octets(mapped ?? address);
  if (v4) {
    const [a, b] = v4;
    if (a === 127) return "loopback";
    if (a === 169 && b === 254) return "link-local";
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return "private";
    if (a === 100 && b >= 64 && b <= 127) return "private";
    return "public";
  }
  if (!/^[0-9a-f:]+$/u.test(address) || !address.includes(":")) return "unknown";
  if (address === "::1") return "loopback";
  if (/^fe[89ab]/u.test(address)) return "link-local";
  if (/^f[cd]/u.test(address)) return "private";
  return "public";
}

export function parseAgentPaths(stdout: string): AgentPaths | undefined {
  const parts = /^--- listening\n([\s\S]*?)^--- connected\n?([\s\S]*)$/mu.exec(stdout);
  if (!parts) return undefined;
  const lines = (text: string) =>
    text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  const listening = lines(parts[1]!).map((local) => addressClass(local.replace(/:[^:]*$/u, "")));
  const connections = lines(parts[2]!).map((line) => {
    const [via = "unknown", address = ""] = line.split(/\s+/u);
    return {
      via: interfaceKind(via),
      source: addressClass(address),
    };
  });
  return { listening, connections };
}

/** The log fact: what the agent listens on, and its connections counted by interface and source class. */
export function agentFact(paths: AgentPaths | undefined) {
  if (!paths) return { fact: "the provider agent's paths", read: false };
  const counted = new Map<string, number>();
  for (const { via, source } of paths.connections)
    counted.set(`${via} ${source}`, (counted.get(`${via} ${source}`) ?? 0) + 1);
  return {
    fact: "the provider agent's paths",
    read: true,
    listening: [...new Set(paths.listening)].sort(),
    connections: [...counted].map(([key, count]) => {
      const [via, source] = key.split(" ");
      return { via, source, count };
    }),
  };
}
