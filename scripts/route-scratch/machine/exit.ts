/**
 * The exit node: tailscaled in a container of its own on the machine, in its own network
 * namespace, unprivileged, with no host path but the CA file. Its one published port is its
 * WireGuard port, and it advertises the machine's own address as its endpoint: its STUN answer
 * comes back over the hairpin as its bridge address, which no peer could reach. Its supervisor
 * (written by the setup script) steers tailscaled by flag files, so the run can freeze, stop and
 * restart it while the container and the node's tailnet state stay.
 */
import { Redacted } from "effect";
import { MachineError, quote, refused, shapes, type Run } from "./command.ts";
import { exitPaths, exitWireGuardPort, images, names, paths } from "./setup.ts";

export interface ExitNode {
  /** Starts the exit container, joins with the key, advertises the exit, approves its routes. */
  start(key: Redacted.Redacted<string>): Promise<{ name: string }>;
  /** One direct call from the exit container to the echo's /ref/<case>, outside the tailnet. */
  reference(caseName: string): Promise<void>;
  /** SIGSTOP to tailscaled, by the PID its supervisor recorded. */
  freeze(): Promise<void>;
  /** SIGCONT. */
  thaw(): Promise<void>;
  /** tailscaled stopped (SIGTERM) and held down; the container stays. */
  stop(): Promise<void>;
  /** tailscaled back, with the same state directory. */
  restart(): Promise<void>;
  /** Restarts tailscaled with or without TS_DEBUG_ALWAYS_USE_DERP=true. */
  relayOnly(on: boolean): Promise<void>;
  /** After teardown: true only when the container, its state directory and its network are gone. */
  gone(): Promise<boolean>;
  /** Stops and removes the container, its state directory and its network. Idempotent. */
  remove(): Promise<void>;
}

export interface Tailnet {
  /** The newest node that registered with the exit's hostname. */
  findExit(): Promise<{ id: string; name: string } | undefined>;
  approveExit(id: string): Promise<void>;
}

/** A fixed script run inside the exit container; every value in it passed its shape check. */
const inExit = (script: string) => {
  if (script.includes("'")) throw new Error("an exit script may not hold a single quote");
  return `docker exec ${names.exit} sh -c '${script}'`;
};
/** Waits up to 30 s inside the container for `condition`, then fails. */
const until = (condition: string) =>
  `for i in $(seq 1 30); do ${condition} && exit 0; sleep 1; done; exit 1`;

export function exitNode(run: Run, echoPort: number, tailnet: Tailnet): ExitNode {
  const failed = "machine_exit_failed" as const;
  const gone = async () => {
    const stdout = await run(
      failed,
      `set -eu
containers=$(docker ps -a --format '{{.Names}}')
volumes=$(docker volume ls -q)
networks=$(docker network ls --format '{{.Name}}')
has() { if printf '%s\\n' "$2" | grep -qx "$1"; then echo 1; else echo 0; fi; }
echo "gone container=$(has ${names.exit} "$containers") volume=$(has ${names.exitState} "$volumes") network=$(has ${names.exitNetwork} "$networks")"`,
    );
    const parts = /^gone container=([01]) volume=([01]) network=([01])$/mu.exec(stdout);
    if (!parts) throw new MachineError(failed);
    return parts.slice(1).every((part) => part === "0");
  };
  return {
    start: async (key) => {
      const value = Redacted.value(key);
      if (!shapes.preauthKey.test(value)) throw refused();
      await run(
        failed,
        `set -eu
test -s ${paths.ca}
test -s ${paths.loginServer}
docker network inspect ${names.exitNetwork} >/dev/null 2>&1 || docker network create --driver bridge -o com.docker.network.bridge.name=${names.exitBridge} ${names.exitNetwork} >/dev/null
docker volume create ${names.exitState} >/dev/null
docker run -d --rm --name ${names.exit} --hostname ${names.exitHostname} --network ${names.exitNetwork} -p ${exitWireGuardPort}:${exitWireGuardPort}/udp -e TS_DEBUG_PRETENDPOINT="$(cut -d/ -f3 ${paths.loginServer}):${exitWireGuardPort}" --cpus 1 --memory 512m --pids-limit 256 --cap-drop ALL --security-opt no-new-privileges --tmpfs /run:rw,nosuid,nodev,size=4m -v ${names.exitState}:${exitPaths.state} -v ${paths.ca}:${exitPaths.ca}:ro --entrypoint sh ${images.tailscale} -c "$(cat ${paths.exitEntry})" >/dev/null
${until(`docker exec ${names.exit} test -S ${exitPaths.socket}`)}`,
      );
      // The key reaches the container on stdin and lives in its memory-backed /run only until
      // `up` returns; it is never in an argument list or the environment.
      await run(
        failed,
        `set -eu
trap 'docker exec ${names.exit} rm -f ${exitPaths.authKey} >/dev/null 2>&1 || true' EXIT
printf '%s' ${quote(value)} | docker exec -i ${names.exit} sh -c 'umask 077 && cat > ${exitPaths.authKey}'
docker exec ${names.exit} tailscale --socket=${exitPaths.socket} up --login-server="$(cat ${paths.loginServer})" --auth-key=file:${exitPaths.authKey} --hostname=${names.exitHostname} --advertise-exit-node --accept-dns=false --timeout=90s >/dev/null 2>&1`,
        120,
      );
      const node = await tailnet.findExit();
      if (!node) throw new MachineError(failed);
      await tailnet.approveExit(node.id);
      return { name: node.name };
    },
    reference: async (caseName) => {
      if (!shapes.case.test(caseName)) throw refused();
      const stdout = await run(
        failed,
        `docker exec ${names.exit} wget -q -O - -T 10 "http://$(cut -d/ -f3 ${paths.loginServer}):${echoPort}/ref/${caseName}"`,
      );
      if (stdout.trim() !== "ok") throw new MachineError(failed);
    },
    freeze: async () => {
      await run(failed, inExit(`kill -STOP "$(cat ${exitPaths.pid})"`));
    },
    thaw: async () => {
      await run(failed, inExit(`kill -CONT "$(cat ${exitPaths.pid})"`));
    },
    stop: async () => {
      await run(
        failed,
        inExit(`touch ${exitPaths.stop}; ${until(`[ ! -e ${exitPaths.pid} ]`)}`),
        60,
      );
    },
    restart: async () => {
      const running = `[ -s ${exitPaths.pid} ] && kill -0 "$(cat ${exitPaths.pid})" 2>/dev/null`;
      await run(failed, inExit(`rm -f ${exitPaths.stop}; ${until(running)}`), 60);
    },
    relayOnly: async (on) => {
      const [want, flip] = on
        ? ["1", `touch ${exitPaths.relay}`]
        : ["0", `rm -f ${exitPaths.relay}`];
      // The supervisor restarts tailscaled only when the flag changed, and not while it is held down.
      const restarted = `new=$(cat ${exitPaths.pid} 2>/dev/null || true); [ -n "$new" ] && [ "$new" != "$old" ]`;
      await run(
        failed,
        inExit(
          `old=$(cat ${exitPaths.pid} 2>/dev/null || true); if [ -e ${exitPaths.relay} ]; then was=1; else was=0; fi; ${flip}; [ "$was" = ${want} ] && exit 0; [ -e ${exitPaths.stop} ] && exit 0; ${until(restarted)}`,
        ),
        60,
      );
    },
    gone,
    remove: async () => {
      await run(
        failed,
        `docker rm -f ${names.exit} >/dev/null 2>&1 || true
for i in $(seq 1 30); do docker ps -a --format '{{.Names}}' | grep -qx ${names.exit} || break; sleep 1; done
docker volume rm -f ${names.exitState} >/dev/null 2>&1 || true
docker network rm ${names.exitNetwork} >/dev/null 2>&1 || true`,
        60,
      );
      if (!(await gone())) throw new MachineError("machine_exit_remove_failed");
    },
  };
}
