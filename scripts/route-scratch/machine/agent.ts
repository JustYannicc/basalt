/**
 * Which way the provider's management agent is reached on the machine: the address it listens on,
 * and for each connection it holds the interface the machine routes that peer through and the
 * peer's address class. The first run keeps the agent's port as the provider ships it; this is the
 * evidence for whether a later run may narrow it to one interface. Only classes and counts leave
 * this module: the run's log is public.
 */
import { boatAgentPort } from "./setup.ts";

export type AddressClass = "any" | "loopback" | "link-local" | "private" | "public" | "unknown";

export interface AgentPaths {
  readonly listening: readonly AddressClass[];
  readonly connections: ReadonlyArray<{ readonly via: string; readonly source: AddressClass }>;
}

// The last field of a listening line is its peer (`*:*`), the one before it the local address; an
// established line's last field is its peer. That holds whether or not ss prints a state column.
export const agentCommand = `set -eu
echo '--- listening'
ss -Hltn '( sport = :${boatAgentPort} )' | awk '{print $(NF-1)}'
echo '--- connected'
ss -Htn state established '( sport = :${boatAgentPort} )' | awk '{print $NF}' | while read -r peer; do
  address=\${peer%:*}; address=\${address#[}; address=\${address%]}
  via=$(ip route get "$address" 2>/dev/null | sed -n 's/.* dev \\([^ ]*\\).*/\\1/p' | head -n 1)
  echo "\${via:-unknown} $address"
done`;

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
      // Interface names only; anything else reads as unknown.
      via: /^[a-z][a-z0-9._-]{0,14}$/u.test(via) ? via : "unknown",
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
