// The scratch stage's Worker: the real RouteGateway, PoolRoutePeer and acquisition receiver, plus a
// stand-in for the pool controller that assigns one scratch route to one scratch owner. The
// exit-node stage adds the gateway's control server and a pool cell that runs main's pool image.
import { DurableObject } from "cloudflare:workers";
import {
  RouteGateway as Gateway,
  routeAcquisition,
  type RouteEnvironment,
} from "../../src/route/gateway.worker.ts";
import { PoolRoutePeer as Peer } from "../../src/route/pool-peer.worker.ts";
import { installRoutePeer } from "../../src/pool/route-peer-intercept.ts";
import { openEnvelope } from "../../src/pool/token.ts";
import { cellClientKey, cellNodeConfig, cellPort, cellProgram } from "./cell.ts";
import { harnessPurpose, scratchOwner, scratchRoute } from "./identity.ts";

interface Env extends RouteEnvironment {
  RouteGateway?: DurableObjectNamespace<RouteGateway>;
  PoolContainer: DurableObjectNamespace<ScratchController>;
  PoolCell?: DurableObjectNamespace<PoolCell>;
  /** The exit-node stage's Boat machine address. It arrives only as a secret binding. */
  ROUTE_SCRATCH_CONTROL_HOST?: string;
  ROUTE_SCRATCH_ECHO_PORT?: string;
}
type Entry = (options: { props: { pool: string } }) => Fetcher;
interface Exports {
  PoolRoutePeer: Entry;
  BarePoolRoutePeer: Entry;
}

const ipv4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;
function machineHost(env: Env) {
  const host = env.ROUTE_SCRATCH_CONTROL_HOST;
  if (!host || !ipv4.test(host)) throw new Error("route_scratch_machine_unbound");
  return host;
}

/** The machine's control server: headscale on 443, reached by the address alone. */
function controlUrl(host: string) {
  const url = new URL("https://route-scratch.invalid");
  url.hostname = host;
  return url.origin;
}

/** The echo stand-in on the same machine, plain HTTP on its own port. */
function echoBase(host: string, port: number) {
  const url = new URL("http://route-scratch.invalid");
  url.hostname = host;
  url.port = String(port);
  return url.origin;
}

/**
 * The gateway reads its control server from its environment, and the gateway object starts it
 * with none, as production does (Tailscale's own control server). Only here is the start given the
 * scratch control server; everything else passes through to the real container.
 */
function withControlServer(container: Container, host: string): Container {
  const start: Container["start"] = (options) =>
    container.start({
      ...options,
      enableInternet: options?.enableInternet ?? true,
      env: { ...options?.env, ROUTE_GATEWAY_CONTROL_URL: controlUrl(host) },
    });
  return new Proxy(container, {
    get(target, property) {
      if (property === "start") return start;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export class RouteGateway extends Gateway {
  constructor(ctx: DurableObjectState, env: Env) {
    // The same seam P2's workerd test uses: the object's own constructor reads ctx.container.
    if (ctx.container && env.ROUTE_SCRATCH_CONTROL_HOST !== undefined)
      Object.defineProperty(ctx, "container", {
        value: withControlServer(ctx.container, machineHost(env)),
      });
    super(ctx, env);
  }
  /** The container dies under the object, as on a deploy or a crash. */
  async scratchKill() {
    await this.ctx.container?.destroy();
    return { killed: true };
  }
}

export class ScratchController extends DurableObject<Env> {
  async routeOwner({ routeId }: { routeId: string }) {
    return routeId === scratchRoute ? scratchOwner : null;
  }
}

export class PoolRoutePeer extends Peer {}

/** A pool whose Worker has no RouteGateway class: the peer must refuse with 1013. */
export class BarePoolRoutePeer extends Peer {
  constructor(ctx: ExecutionContext<{ pool: string }>, env: Env) {
    super(ctx, { ...env, RouteGateway: undefined });
  }
}

const controllerId = (env: Env) => env.PoolContainer.jurisdiction("eu").idFromName("pool");

/**
 * One pool cell: main's pool image with the scratch entrypoint. Its route peer reaches
 * `route-peer.internal` through the same intercept a pool controller installs, with the scratch
 * controller as the pool that owns the route.
 */
export class PoolCell extends DurableObject<Env> {
  private async ready() {
    const container = this.ctx.container;
    if (!container) throw new Error("route_scratch_cell_unbound");
    if (!container.running) {
      await installRoutePeer(this.ctx, controllerId(this.env).toString());
      const port = Number(this.env.ROUTE_SCRATCH_ECHO_PORT);
      if (!Number.isInteger(port) || port < 1 || port > 65_535)
        throw new Error("route_scratch_echo_unbound");
      container.start({
        enableInternet: true,
        entrypoint: ["python3", "-c", cellProgram],
        env: { CELL_NODE_CONFIG: cellNodeConfig(echoBase(machineHost(this.env), port)) },
      });
    }
    const port = container.getTcpPort(cellPort);
    // A cold start pulls the whole pool image first.
    for (let attempt = 0; attempt < 240; attempt += 1) {
      const answer = await port
        .fetch("http://cell/v1/models", { headers: { Authorization: `Bearer ${cellClientKey}` } })
        .catch(() => undefined);
      await answer?.body?.cancel();
      if (answer?.ok) return port;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    throw new Error("route_scratch_cell_not_ready");
  }

  override async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname === "/restart") {
      await this.ctx.container?.destroy();
      return Response.json({ restarted: true });
    }
    if (url.pathname !== "/v1/messages" || request.method !== "POST")
      return new Response(null, { status: 404 });
    const port = await this.ready();
    return port.fetch("http://cell/v1/messages", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cellClientKey}`,
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
      },
      body: request.body,
    });
  }
}

/** Every path but the receiver needs a fresh envelope signed with the run's own key. */
async function allowed(url: URL, env: Env) {
  const auth = url.searchParams.get("auth");
  const claims = auth && (await openEnvelope(env.POOL_APP_SIGNING_KEY, harnessPurpose, auth));
  return (
    !!claims &&
    typeof claims === "object" &&
    "expiresAt" in claims &&
    typeof claims.expiresAt === "number" &&
    claims.expiresAt > Date.now()
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname === "/route/v1/acquisitions") return routeAcquisition(request, env);
    if (!(await allowed(url, env))) return new Response(null, { status: 404 });
    const pool = controllerId(env).toString();
    const peer = /^\/(peer|bare)\/([a-z0-9_]+)$/u.exec(url.pathname);
    if (peer) {
      const exports = ctx.exports as unknown as Exports;
      const entry = peer[1] === "bare" ? exports.BarePoolRoutePeer : exports.PoolRoutePeer;
      return entry({ props: { pool } }).fetch(
        new Request(`http://route-peer.internal/route/${peer[2]}`, { headers: request.headers }),
      );
    }
    if (url.pathname === "/kill") {
      const gateways = env.RouteGateway!.jurisdiction("eu");
      return Response.json(await gateways.get(gateways.idFromName(scratchRoute)).scratchKill());
    }
    const cell = /^\/cell(\/restart|\/v1\/messages)$/u.exec(url.pathname);
    if (cell && env.PoolCell) {
      const cells = env.PoolCell.jurisdiction("eu");
      const poolCell = cells.get(cells.idFromName("cell"));
      return poolCell.fetch(`http://cell${cell[1]}`, {
        method: request.method,
        body: request.method === "POST" ? request.body : null,
      });
    }
    return new Response(null, { status: 404 });
  },
};
