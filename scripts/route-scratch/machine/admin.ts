/**
 * The scratch machine as the run drives it, over Boat's command API only: the control server's TLS
 * and start, keys and approvals, the tailnet's nodes, the stand-in's cases and verdicts, and the
 * exit node. headscale's JSON carries tailnet addresses and keys; only the fields below leave it.
 */
import { Redacted } from "effect";
import { isPublicIPv4, isSandboxId, type BoatClient } from "../boat.ts";
import {
  MachineError,
  parseJson,
  pem,
  quote,
  record,
  refused,
  runner,
  shapes,
  type MachineErrorCode,
} from "./command.ts";
import { echoControl, type EchoControl } from "./echo-control.ts";
import { agentCommand, parseAgentPaths, type AgentPaths } from "./agent.ts";
import { firewallCommand, parseFirewall, type FirewallView } from "./firewall.ts";
import { exitNode, type ExitNode } from "./exit.ts";
import { home, images, names, paths, validEchoPort } from "./setup.ts";

export { MachineError, type MachineErrorCode } from "./command.ts";
export type { EchoControl, EchoVerdict } from "./echo-control.ts";
export type { FirewallView } from "./firewall.ts";
export type { ExitNode } from "./exit.ts";

export interface TailnetNode {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
  readonly exitApproved: boolean;
}

export interface ScratchMachine {
  /** Polls the setup marker over exec until ready (5 min max). */
  ready(): Promise<void>;
  /** What the machine lets in from outside now: its input chain, Boat's tunnel port, Docker's published ports. */
  firewall(): Promise<FirewallView>;
  /** The provider agent's listener and connections by address class and return-route interface kind; undefined when unreadable. */
  agentPaths(): Promise<AgentPaths | undefined>;
  /** The machine generates its TLS key; returns only a PEM CSR. */
  csr(): Promise<string>;
  /** Installs the runner-signed cert and CA, sets server_url to https://<address>, starts headscale, waits until `headscale users list` answers, creates user `scratch`. */
  install(input: { cert: string; ca: string; address: Redacted.Redacted<string> }): Promise<void>;
  /** A single-use, 1-hour pre-auth key for user `scratch`. */
  preauthKey(): Promise<Redacted.Redacted<string>>;
  /** Approves an interactive login: the key is the last path segment of the gateway's login URL. */
  approve(loginUrl: Redacted.Redacted<string>): Promise<void>;
  /** Our nodes: id, given name, online, approved routes. No addresses. */
  nodes(): Promise<ReadonlyArray<TailnetNode>>;
  deleteNode(name: string): Promise<void>;
  setExitRoutes(name: string, approved: boolean): Promise<void>;
  echo: EchoControl;
  exit: ExitNode;
}

const headscale = `docker exec ${names.headscale} headscale`;
const exitRoutes = "0.0.0.0/0,::/0";
const readyPollMs = 5_000;
const readyTimeoutMs = 5 * 60_000;

export function scratchMachine(
  boat: Pick<BoatClient, "exec">,
  sandboxId: string,
  options: {
    readonly echoPort: number;
    readonly now?: () => number;
    readonly sleep?: (ms: number) => Promise<void>;
  },
): ScratchMachine {
  if (!isSandboxId(sandboxId) || !validEchoPort(options.echoPort)) throw refused();
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const run = runner(boat, sandboxId);

  const userId = async (code: MachineErrorCode) => {
    const listed = parseJson(code, await run(code, `${headscale} users list -o json`)) ?? [];
    if (!Array.isArray(listed)) throw new MachineError(code);
    const id = listed.map(record).find((user) => user?.name === names.user)?.id;
    const text = typeof id === "number" || typeof id === "string" ? String(id) : undefined;
    if (text !== undefined && !shapes.id.test(text)) throw new MachineError(code);
    return text;
  };

  const listNodes = async (code: MachineErrorCode) => {
    const listed = parseJson(code, await run(code, `${headscale} nodes list -o json`)) ?? [];
    if (!Array.isArray(listed)) throw new MachineError(code);
    return listed.map((item) => {
      const node = record(item);
      const id =
        typeof node?.id === "number" || typeof node?.id === "string" ? String(node.id) : "";
      const name = node?.given_name;
      const approved = node?.approved_routes ?? [];
      if (!shapes.id.test(id) || typeof name !== "string" || !shapes.name.test(name))
        throw new MachineError(code);
      if (
        !Array.isArray(approved) ||
        (node?.online !== undefined && typeof node.online !== "boolean")
      )
        throw new MachineError(code);
      return {
        id,
        name,
        hostname: node?.name,
        online: node?.online === true,
        exitApproved: approved.includes("0.0.0.0/0"),
      };
    });
  };

  const nodeId = async (name: string) => {
    if (!shapes.name.test(name)) throw refused();
    const node = (await listNodes("machine_nodes_failed")).find((item) => item.name === name);
    if (!node) throw new MachineError("machine_node_missing");
    return node.id;
  };

  const approveRoutes = (code: MachineErrorCode, id: string, approved: boolean) =>
    run(
      code,
      `${headscale} nodes approve-routes --identifier ${id} --routes ${quote(approved ? exitRoutes : "")}`,
    );

  return {
    agentPaths: async () => parseAgentPaths(await run("machine_agent_failed", agentCommand, 30)),
    firewall: async () => {
      const view = parseFirewall(await run("machine_firewall_failed", firewallCommand, 30));
      if (!view) throw new MachineError("machine_firewall_failed");
      return view;
    },
    ready: async () => {
      const deadline = now() + readyTimeoutMs;
      const command = `if [ -e ${paths.ready} ]; then echo ready; elif [ -e ${paths.failed} ]; then echo failed; else echo waiting; fi`;
      for (;;) {
        try {
          const state = (await run("machine_not_ready", command, 30)).trim();
          if (state === "ready") return;
          if (state === "failed") throw new MachineError("machine_setup_failed");
        } catch (error) {
          // Boat answers 409 boat_starting while a fresh machine's agent is still starting; a
          // stopped or failed machine is 409 sandbox_not_ready, which waiting won't fix.
          const starting =
            error instanceof MachineError &&
            error.boatStatus === 409 &&
            error.boatCode !== "sandbox_not_ready";
          if (!starting) throw error;
        }
        if (now() > deadline) throw new MachineError("machine_not_ready");
        await sleep(readyPollMs);
      }
    },
    csr: async () => {
      const stdout = await run(
        "machine_csr_failed",
        `set -eu
sudo test -s ${paths.tlsKey} || sudo sh -c 'umask 077 && openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out ${paths.tlsKey} 2>/dev/null'
sudo openssl req -new -key ${paths.tlsKey} -subj /CN=route-scratch`,
      );
      const block =
        /-----BEGIN CERTIFICATE REQUEST-----\n[A-Za-z0-9+/=\n]+?-----END CERTIFICATE REQUEST-----\n?/u.exec(
          stdout,
        );
      if (!block) throw new MachineError("machine_csr_failed");
      try {
        return pem(block[0], "CERTIFICATE REQUEST");
      } catch {
        throw new MachineError("machine_csr_failed");
      }
    },
    install: async (input) => {
      const cert = pem(input.cert, "CERTIFICATE");
      const ca = pem(input.ca, "CERTIFICATE");
      const address = Redacted.value(input.address);
      if (!isPublicIPv4(address)) throw refused();
      const failed = "machine_install_failed" as const;
      // The one command that carries the address: the control server's URL, the file later steps
      // read it from, and the exit's hairpin. Boat doesn't document whether the address is on the
      // machine's own interface, so the exit's calls to it are turned back to the machine here
      // rather than left to a hairpin at Boat's edge that may not exist.
      await run(
        failed,
        `set -eu
printf '%s' ${quote(cert)} | sudo tee ${paths.tlsCert} >/dev/null
printf '%s' ${quote(ca)} > ${paths.ca}
chmod 0644 ${paths.ca}
[ "$(sudo openssl x509 -noout -pubkey -in ${paths.tlsCert})" = "$(sudo openssl pkey -pubout -in ${paths.tlsKey})" ]
sudo openssl verify -CAfile ${paths.ca} ${paths.tlsCert} >/dev/null
sudo sed -i 's|^server_url: .*$|server_url: https://${address}|' ${paths.config}
printf 'https://%s\\n' ${quote(address)} > ${paths.loginServer}
sudo nft -f - <<'ROUTE_SCRATCH_NFT'
table ip route_scratch_hairpin
delete table ip route_scratch_hairpin
table ip route_scratch_hairpin {
  chain prerouting {
    type nat hook prerouting priority dstnat; policy accept;
    iifname "${names.exitBridge}" ip daddr ${address} redirect
  }
}
ROUTE_SCRATCH_NFT`,
      );
      // Root in its container only to bind 443 on the host's network; every other capability is
      // dropped, so its files are root's own.
      await run(
        failed,
        `docker rm -f ${names.headscale} >/dev/null 2>&1 || true
docker run -d --name ${names.headscale} --network host --restart on-failure:5 --user 0:0 --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges --memory 512m -v ${paths.config}:/etc/headscale/config.yaml:ro -v ${home}/headscale/tls:/certs:ro -v ${home}/headscale/lib:/var/lib/headscale -v ${home}/headscale/run:/var/run/headscale ${images.headscale} serve >/dev/null`,
      );
      await run(
        failed,
        `for i in $(seq 1 60); do ${headscale} users list >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1`,
        90,
      );
      if ((await userId(failed)) === undefined) {
        await run(failed, `${headscale} users create ${names.user}`);
        if ((await userId(failed)) === undefined) throw new MachineError(failed);
      }
    },
    preauthKey: async () => {
      const failed = "machine_preauth_failed" as const;
      const id = await userId(failed);
      if (id === undefined) throw new MachineError(failed);
      const created = record(
        parseJson(
          failed,
          await run(failed, `${headscale} preauthkeys create --user ${id} --expiration 1h -o json`),
        ),
      );
      const key = created?.key;
      if (typeof key !== "string" || !shapes.preauthKey.test(key)) throw new MachineError(failed);
      return Redacted.make(key);
    },
    approve: async (loginUrl) => {
      let segment: string | undefined;
      try {
        const url = new URL(Redacted.value(loginUrl));
        segment =
          url.protocol === "https:" ? url.pathname.split("/").filter(Boolean).at(-1) : undefined;
      } catch {
        segment = undefined;
      }
      if (segment === undefined || !shapes.authId.test(segment)) throw refused();
      // The form the local rig proved on this headscale version; 0.29 also offers `auth register`.
      await run(
        "machine_approve_failed",
        `${headscale} nodes register --user ${names.user} --key ${quote(segment)}`,
      );
    },
    nodes: async () =>
      (await listNodes("machine_nodes_failed")).map(({ id, name, online, exitApproved }) => ({
        id,
        name,
        online,
        exitApproved,
      })),
    deleteNode: async (name) => {
      const id = await nodeId(name);
      await run("machine_delete_failed", `${headscale} nodes delete --identifier ${id} --force`);
    },
    setExitRoutes: async (name, approved) => {
      await approveRoutes("machine_routes_failed", await nodeId(name), approved);
    },
    echo: echoControl(run),
    exit: exitNode(run, options.echoPort, {
      findExit: async () => {
        const joined = (await listNodes("machine_exit_failed"))
          .filter((node) => node.hostname === names.exitHostname)
          .sort((a, b) => Number(b.id) - Number(a.id))[0];
        return joined && { id: joined.id, name: joined.name };
      },
      approveExit: async (id) => {
        await approveRoutes("machine_exit_failed", id, true);
      },
    }),
  };
}
