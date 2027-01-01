/**
 * What the scratch machine runs once at boot: the pinned images, the stand-in provider, the exit's
 * supervisor, the control server's config, and a host firewall. Boat keeps this text in its record
 * and the plan keeps it too, so it holds no secret and no address; `install` fills in the address.
 */
import { readFileSync } from "node:fs";

/** Pinned by digest exactly as the local rig pins them, so nothing on the machine can drift. */
export const images = {
  headscale:
    "headscale/headscale@sha256:11f81665e842809db9fe3006a38c56a66e968baa5abd4bac498e86445572b970",
  tailscale:
    "tailscale/tailscale@sha256:72c1e19e0aedca96b8533bbb0b4368564410ff20b17e53b804eb6c1f04a31be4",
  python:
    "python:3.12-slim-bookworm@sha256:e697c81897302a4c4333bade000d98038fbb21eb064f8ee1fd42d02ebcd9d337",
} as const;

export const home = "/home/user/route-scratch";
export const paths = {
  ready: `${home}/ready`,
  failed: `${home}/failed`,
  echo: `${home}/echo.py`,
  echoctl: `${home}/echoctl.py`,
  exitEntry: `${home}/exit-entry.sh`,
  /** The CA certificate: the one host file the exit container mounts, read-only. */
  ca: `${home}/ca.crt`,
  /** `https://<address>`, written by `install`, so later steps never carry the address again. */
  loginServer: `${home}/login-server`,
  headscale: `${home}/headscale`,
  config: `${home}/headscale/config.yaml`,
  tlsKey: `${home}/headscale/tls/tls.key`,
  tlsCert: `${home}/headscale/tls/tls.crt`,
} as const;

export const names = {
  headscale: "route-scratch-headscale",
  echo: "route-scratch-echo",
  exit: "route-scratch-exit",
  exitNetwork: "route-scratch-exit",
  exitState: "route-scratch-exit-state",
  /** Named so the hairpin rule can match the exit's own traffic before the bridge exists. */
  exitBridge: "rs-exit0",
  exitHostname: "scratch-exit",
  user: "scratch",
} as const;

/** Inside the exit container. */
export const exitPaths = {
  state: "/var/lib/route-scratch",
  pid: "/var/lib/route-scratch/tailscaled.pid",
  stop: "/var/lib/route-scratch/stop",
  relay: "/var/lib/route-scratch/relay",
  socket: "/run/tailscale/tailscaled.sock",
  authKey: "/run/route-scratch/authkey",
  ca: "/etc/route-scratch/ca.crt",
} as const;

/**
 * Boat's agent takes commands, snapshots and health checks on this port; closing it would lock the
 * run out of the machine (https://docs.boat.dev/hosting/firewall.md).
 */
export const boatAgentPort = 8911;
/**
 * The exit's WireGuard port, published from its container and open in the firewall, so the
 * gateway can reach the exit directly; without it every path is the relay, and the relay case
 * would prove nothing.
 */
export const exitWireGuardPort = 41641;
// The control server's own ports, the relay's STUN port, Boat's agent, the exit's WireGuard port
// and headscale's loopback listeners: the stand-in may take none of them.
const takenPorts = new Set([443, 3478, boatAgentPort, exitWireGuardPort, 9090, 50443]);

export const validEchoPort = (port: number) =>
  Number.isInteger(port) && port >= 1024 && port <= 65_535 && !takenPorts.has(port);

const headscaleConfig = `server_url: https://unset.invalid
listen_addr: 0.0.0.0:443
tls_cert_path: /certs/tls.crt
tls_key_path: /certs/tls.key
metrics_listen_addr: 127.0.0.1:9090
grpc_listen_addr: 127.0.0.1:50443
noise:
  private_key_path: /var/lib/headscale/noise_private.key
prefixes:
  v4: 100.64.0.0/10
  v6: fd7a:115c:a1e0::/48
  allocation: sequential
derp:
  server:
    enabled: true
    region_id: 999
    region_code: scratch
    region_name: Scratch relay
    stun_listen_addr: 0.0.0.0:3478
    private_key_path: /var/lib/headscale/derp_server_private.key
    automatically_add_embedded_derp_region: true
  urls: []
  paths: []
  auto_update_enabled: false
database:
  type: sqlite
  sqlite:
    path: /var/lib/headscale/db.sqlite
dns:
  magic_dns: false
  override_local_dns: false
  nameservers:
    global: []
unix_socket: /var/run/headscale/headscale.sock
unix_socket_permission: "0770"
log:
  level: info
`;

const echoctl = `import runpy, sys
sys.argv = ["echo.py", "ctl", *sys.argv[1:]]
runpy.run_path("${paths.echo}", run_name="__main__")
`;

// The exit's supervisor, PID 1 of its container. Flag files steer it, so the run can stop, freeze
// and restart tailscaled while the container, and the node's tailnet state, stay.
const exitEntry = `state=${exitPaths.state}
deadline=$(( $(date +%s) + 5400 ))
export SSL_CERT_FILE=${exitPaths.ca}
export TS_NO_LOGS_NO_SUPPORT=true
mkdir -p "$state/tailscaled" /run/tailscale /run/route-scratch
pid=""
mode=""
alive() {
  [ -n "$pid" ] && [ -r "/proc/$pid/status" ] && ! grep -q '^State:[[:space:]]*Z' "/proc/$pid/status"
}
halt() {
  if [ -n "$pid" ]; then
    kill -TERM "$pid" 2>/dev/null
    kill -CONT "$pid" 2>/dev/null
    wait "$pid" 2>/dev/null
  fi
  pid=""
  rm -f ${exitPaths.pid}
}
trap 'halt; exit 0' TERM INT
while [ "$(date +%s)" -lt "$deadline" ]; do
  want=direct
  [ -e ${exitPaths.relay} ] && want=relay
  if [ -e ${exitPaths.stop} ]; then
    halt
  else
    if [ -n "$pid" ] && { ! alive || [ "$want" != "$mode" ]; }; then halt; fi
    if [ -z "$pid" ]; then
      mode=$want
      if [ "$mode" = relay ]; then
        TS_DEBUG_ALWAYS_USE_DERP=true tailscaled --tun=userspace-networking --port=${exitWireGuardPort} --statedir="$state/tailscaled" --socket=${exitPaths.socket} &
      else
        tailscaled --tun=userspace-networking --port=${exitWireGuardPort} --statedir="$state/tailscaled" --socket=${exitPaths.socket} &
      fi
      pid=$!
      echo "$pid" > ${exitPaths.pid}
    fi
  fi
  sleep 1 &
  wait $!
done
halt
`;

const heredoc = (target: string, content: string, delimiter: string) => {
  if (content.split("\n").includes(delimiter))
    throw new Error(`${delimiter} occurs in its content`);
  return `${target} <<'${delimiter}'\n${content.endsWith("\n") ? content : `${content}\n`}${delimiter}`;
};

/** The boot script, byte for byte the same for the same port: any change replaces the machine. */
export function setupScript({ echoPort }: { readonly echoPort: number }): string {
  if (!validEchoPort(echoPort)) throw new Error("the echo port is outside 1024-65535 or taken");
  const echo = readFileSync(new URL("./echo.py", import.meta.url), "utf8");
  return `#!/usr/bin/env bash
# The route proof's scratch machine. See scripts/route-scratch/machine in the repository.
set -Eeuo pipefail
umask 022
rs=${home}
mkdir -p "$rs"
rm -f ${paths.ready} ${paths.failed}
trap 'echo failed > ${paths.failed}' ERR

# Boat's base environment ships Docker (docs.boat.dev/machines/tools); a later image might not.
if ! command -v docker >/dev/null 2>&1; then
  sudo apt-get update -q
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q docker.io
  sudo systemctl start docker
  sudo setfacl -m "u:$(id -u):rw" /var/run/docker.sock
fi
if ! command -v nft >/dev/null 2>&1; then
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q nftables
fi
# Docker can start a few seconds after Boat reports the machine ready.
for _ in $(seq 1 120); do docker info >/dev/null 2>&1 && break; sleep 1; done
docker info >/dev/null
for image in ${images.headscale} ${images.tailscale} ${images.python}; do
  docker pull -q "$image" >/dev/null
done

${heredoc(`cat > ${paths.echo}`, echo, "ROUTE_SCRATCH_ECHO")}
${heredoc(`cat > ${paths.echoctl}`, echoctl, "ROUTE_SCRATCH_ECHOCTL")}
${heredoc(`cat > ${paths.exitEntry}`, exitEntry, "ROUTE_SCRATCH_EXIT")}
sudo install -d -m 0700 -o root -g root "$rs/headscale" "$rs/headscale/lib" "$rs/headscale/run" "$rs/headscale/tls"
${heredoc(`sudo tee ${paths.config} >/dev/null`, headscaleConfig, "ROUTE_SCRATCH_HEADSCALE")}
sudo chmod 0600 ${paths.config}

# Boat's own ufw refuses inbound connections unless a port is opened in it; the table below then
# drops everything this machine doesn't serve, whatever ufw holds.
if command -v ufw >/dev/null 2>&1; then
  sudo ufw allow 443/tcp >/dev/null
  sudo ufw allow 3478/udp >/dev/null
  sudo ufw allow ${echoPort}/tcp >/dev/null
  sudo ufw allow ${exitWireGuardPort}/udp >/dev/null
fi
# WireGuard authenticates every packet itself, so its listening port stays open for Boat's tunnel
# even if the tunnel's conntrack entry lapses while the machine is quiet.
wg_rule=""
wg_port=$(sudo wg show wg0 listen-port 2>/dev/null || true)
case "$wg_port" in ''|0|*[!0-9]*) ;; *) wg_rule="udp dport $wg_port accept" ;; esac
sudo nft -f - <<ROUTE_SCRATCH_NFT
table inet route_scratch
delete table inet route_scratch
table inet route_scratch {
  chain input {
    type filter hook input priority 0; policy drop;
    iif "lo" accept
    ct state established,related accept
    ct state invalid drop
    # IPv6 itself stops working without neighbour discovery, and address leases without DHCP.
    icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-advert, packet-too-big, destination-unreachable, time-exceeded, parameter-problem } accept
    udp sport 67 udp dport 68 accept
    # DHCPv6 answers come only from the link, as ufw's own default allows them.
    ip6 saddr fe80::/10 ip6 daddr fe80::/10 udp sport 547 udp dport 546 accept
    tcp dport ${boatAgentPort} accept
    tcp dport { 443, ${echoPort} } accept
    udp dport { 3478, ${exitWireGuardPort} } accept
    $wg_rule
  }
}
ROUTE_SCRATCH_NFT

docker rm -f ${names.echo} >/dev/null 2>&1 || true
docker run -d --name ${names.echo} --network host --restart on-failure:5 --user "$(id -u):$(id -g)" \\
  --cap-drop ALL --security-opt no-new-privileges --memory 256m --read-only \\
  -v "$rs:$rs" ${images.python} python3 -I ${paths.echo} serve --port ${echoPort} >/dev/null
for _ in $(seq 1 60); do python3 -I ${paths.echoctl} ping >/dev/null 2>&1 && break; sleep 1; done
python3 -I ${paths.echoctl} ping >/dev/null
echo ok > ${paths.ready}
`;
}
