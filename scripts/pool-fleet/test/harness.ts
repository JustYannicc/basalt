import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RuntimeFleetConfiguration } from "../../../src/pool/runtime-fleet/configuration.ts";
import { RuntimeFleetState, type FleetRow } from "../../../src/pool/runtime-fleet/state.ts";
import { RuntimeProviderReader } from "../../../src/pool/runtime-provider/read.ts";
import { observeBoundProvider } from "../../../src/pool/runtime-provider/observation.ts";
import { handleRuntimeHandoff, type HandoffFleet } from "../../../src/pool/runtime-slots/http.ts";
import { crashNonceKey } from "../../../src/pool/runtime-crash-contract.ts";
import type { SlotIdentity } from "../../../src/pool/runtime-slots/contract.ts";
import { openEnvelope } from "../../../src/pool/token.ts";
import { nativeModelHeader } from "../../../src/pool/native-contract.ts";
import {
  nativeUsagePath,
  type NativeUsageRecord,
} from "../../../src/pool/native-usage-contract.ts";
import {
  runtimeHandoffCommandPrefix,
  runtimeHandoffPath,
} from "../../../src/pool/runtime-slots/handoff-command.ts";
import { throughController } from "../../../src/pool/operations-call.ts";
import { SlotMemory } from "../../pool-tests/runtime-slot-storage.ts";
import { StorageBookmarks } from "../../../src/pool/storage-bookmark.ts";
import { PoolAcceptanceClient } from "../../pool-acceptance/client.ts";
import type { PoolOperationsTarget } from "../../pool-operations.ts";
import type { DispatchDependencies } from "../dispatch.ts";
import {
  envelope,
  resolvedApplication,
  scriptListItem,
  workerDeployment,
  workerSettings,
} from "./cloudflare-shapes.ts";

export const accountId = "0123456789abcdef0123456789abcdef";
export const worker = "fixture-pool-worker";
const signingKey = "a".repeat(64);
const code = { candidate: "c".repeat(40), workerInput: "d".repeat(64) };
const controllerId = "e".repeat(64);
const digestOf = (seed: string) => `sha256:${seed.repeat(64).slice(0, 64)}`;
export const colours = {
  blue: { id: "app-blue", namespace: "ns-blue", image: digestOf("1"), input: "blue-input-hash" },
  green: {
    id: "app-green",
    namespace: "ns-green",
    image: digestOf("2"),
    input: "green-input-hash",
  },
};
export const primary: SlotIdentity = {
  format: "pool-runtime-slot-v1",
  controllerId,
  slotId: "legacy",
  applicationId: "app-root",
  applicationVersion: "57",
  instanceId: controllerId,
  imageDigest: digestOf("3"),
  imageInput: "root-input",
  bootId: "primary-boot",
};

async function listen(
  handler: (request: IncomingMessage, body: string) => Response | Promise<Response>,
) {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const reply = await handler(request, body);
    response.writeHead(reply.status, Object.fromEntries(reply.headers));
    response.end(Buffer.from(await reply.arrayBuffer()));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

export interface HarnessOptions {
  /** Boot the pool API stamps on each streamed turn, by call index. */
  boot?: (index: number, fleetEnabled: boolean) => string;
  /** A cell's turns fail with this status; a function decides per turn, so a test can break a cell later. */
  turnStatus?: number | (() => number | undefined);
  /** Simulates the controller starting a ready cell once the fleet is enabled. */
  startCell?: boolean;
  /** What the Worker's POOL_PROVIDER_OBSERVATION_TOKEN Secrets Store binding returns; null is empty. */
  providerSecret?: string | null;
  /** Rows the device usage read returns for one of the lane's sessions, by the order it was first read. */
  usage?: (index: number) => NativeUsageRecord[];
  /** A status the device usage read answers instead of rows, as the route does failing closed. */
  usageStatus?: number;
  /** Turns, by call index, the pool refuses with its user-cap 429. */
  capped?: (index: number) => boolean;
  /** The acceptance device is outside a dedicated acceptance pool: the lane holds no owner access. */
  deviceOnly?: boolean;
  /** The test device of an identity other than acceptance: device-only, and no pool a crash may cut. */
  otherIdentity?: boolean;
  /** The account the pool's owner usage records name; a foreign one must fail the usage check. */
  usageAccount?: string;
  /** How many success rows the pool owner's usage read returns for one session; one by default. */
  ownerRows?: number;
  /** Owner usage reads, by their order, that the route answers with HTTP 500 instead of rows. */
  ownerFailure?: (read: number) => boolean;
  /** What the controller's inspect reports for the pool's own usage rollup backfill. */
  usageRollup?: unknown;
  /** What the controller's inspect reports for the pool's own capture-hour counts. */
  captureHours?: unknown;
  /** What the controller's inspect reports as the root's last recovery. */
  lastRecovery?: unknown;
  /**
   * Fields the fleet inspect adds to a row, as production's adds a quarantined start's first start;
   * without it the rows carry none, as from a controller on older code.
   */
  inspectedRow?: (row: FleetRow) => Record<string, unknown>;
  /** While true, the controller still holds blue's image input from before the settings' deploy. */
  bindingsLag?: () => boolean;
  /**
   * When the PoolWorker's latest deployment was made (ms), or how reading it fails: `unanswered` is
   * an HTTP 503, `none` an empty list. By default it was days before any run.
   */
  deployedAt?: number | "unanswered" | "none";
  /**
   * A handoff command the bridge fails: a thrown error, or an answer returned as it is. A bare
   * answer carries no pool mark, so it is one the Worker never made; one built through
   * `throughController` is the pool's own.
   */
  handoffFailure?: (action: string) => Error | Response | undefined;
  /** The controller's own refusal of a crash it received for a cell, through the real handler. */
  crashRefusal?: (identity: SlotIdentity) => Error | undefined | Promise<Error | undefined>;
  /** Ready cells the controller starts once the fleet is enabled; 1 when unset. */
  cells?: number;
  /** The pool the test device's secret names; `testPool` when unset. */
  devicePool?: string;
  /** As production's upkeep does, a disabled fleet's rows drain and retire (at once, here). */
  drainOnDisable?: boolean;
  /** While true, a colour's application read-back carries a rollout Cloudflare still runs. */
  rolling?: (applicationId: string) => boolean;
  /** The models the pool lists; one by default. */
  models?: readonly string[];
  /** A turn on this model is refused as the pool's node relays Home's quota refusal, with this code. */
  quota?: (model: string) => "usage_credit_policy_denied" | "model_cooldown" | undefined;
}

/** The pool the acceptance device's calls run in, as a real pool's id is shaped. */
export const testPool = "app_11111111-1111-4111-8111-111111111111";

/** The acceptance device's own Home key, as the device usage read reports it. */
export const deviceKey = 41;
/** One success row of the device's key, served by one of the pool's many accounts. */
export const ownRow = (
  index: number,
  extra: Partial<NativeUsageRecord> = {},
): NativeUsageRecord => ({
  id: `usage-${index}`,
  status: "success",
  at: new Date().toISOString(),
  key: deviceKey,
  account: `pool-account-${index % 12}`,
  inPool: true,
  ...extra,
});

export async function harness(options: HarnessOptions = {}) {
  const cloudflareReads: string[] = [];
  const cloudflare = await listen((request) => {
    const path = new URL(request.url!, "http://local").pathname;
    cloudflareReads.push(path);
    const base = `/client/v4/accounts/${accountId}`;
    if (path === `${base}/workers/scripts`)
      return Response.json(
        envelope([
          {
            ...scriptListItem,
            id: "other-site",
            tags: ["alchemy:stack:basalt", "alchemy:stage:production", "alchemy:id:PublicSite"],
          },
          {
            ...scriptListItem,
            id: worker,
            tags: [
              "alchemy:stack:basalt",
              "alchemy:stage:production",
              "alchemy:id:PoolWorker",
              "alchemy:dos:PoolContainer",
            ],
          },
        ]),
      );
    if (path === `${base}/workers/scripts/${worker}/deployments`) {
      const at = options.deployedAt ?? Date.parse("2026-11-18T18:51:18Z");
      if (at === "unanswered") return new Response(null, { status: 503 });
      // Newest first, as Cloudflare lists them.
      return Response.json(
        envelope({
          deployments:
            at === "none"
              ? []
              : [new Date(at).toISOString(), "2026-11-01T09:00:00Z"].map(workerDeployment),
        }),
      );
    }
    if (path === `${base}/workers/scripts/${worker}/settings`)
      return Response.json(
        envelope({
          ...workerSettings,
          bindings: [
            ...workerSettings.bindings,
            ...Object.entries({
              POOL_BLUE_APPLICATION_ID: colours.blue.id,
              POOL_BLUE_IMAGE_HASH: colours.blue.input,
              POOL_GREEN_APPLICATION_ID: colours.green.id,
              POOL_GREEN_IMAGE_HASH: colours.green.input,
              POOL_CONTAINER_APPLICATION_ID: primary.applicationId,
              POOL_IMAGE_HASH: primary.imageInput,
            }).map(([name, text]) => ({ name, text, type: "plain_text" })),
          ],
        }),
      );
    const root = {
      id: primary.applicationId,
      namespace: "ns-root",
      image: primary.imageDigest,
      input: primary.imageInput,
    };
    for (const colour of [...Object.values(colours), root])
      if (path === `${base}/containers/applications/${colour.id}`)
        return Response.json(
          envelope({
            ...structuredClone(resolvedApplication),
            id: colour.id,
            account_id: accountId,
            name: `pool-runtime-${colour.id}`,
            ...(colour === root ? { version: 57, instances: 1, max_instances: 1 } : {}),
            // The one field a rollout adds (src/pool/runtime-provider/application.ts).
            ...(options.rolling?.(colour.id) ? { active_rollout_id: "rollout" } : {}),
            configuration: {
              ...structuredClone(resolvedApplication.configuration),
              image: `registry.example/${accountId}/pool@${colour.image}`,
            },
            durable_objects: { namespace_id: colour.namespace },
          }),
        );
    return new Response(null, { status: 404 });
  });

  const storage = new SlotMemory();
  const state = new RuntimeFleetState(storage, 4);
  // Read live, so a test that rebuilds the colours (a release's new images) moves them as a deploy does.
  const bindings = () =>
    (["blue", "green"] as const).map((color) => ({
      color,
      applicationId: colours[color].id,
      imageInput: colours[color].input,
    }));
  // As in production, the configuration and fleet-inspect read the controller's one set of bindings.
  const currentBindings = () =>
    options.bindingsLag?.()
      ? bindings().map((binding) =>
          binding.color === "blue" ? { ...binding, imageInput: "0".repeat(64) } : binding,
        )
      : bindings();
  // The controller observes providers exactly as in production; only the host is local.
  const provider = new RuntimeProviderReader("observation-token", (input, init) =>
    fetch(input.replace("https://api.cloudflare.com", cloudflare.origin), init),
  );
  const configuration = new RuntimeFleetConfiguration({
    storage,
    controllerId,
    code,
    bindings: () => currentBindings(),
    legacy: async () => primary,
    occupied: (transaction) => state.inspect(transaction),
    provider,
  });
  const cell: SlotIdentity = {
    format: "pool-runtime-slot-v1",
    controllerId,
    slotId: "runtime-cell-1",
    applicationId: colours.blue.id,
    applicationVersion: "1",
    instanceId: "f".repeat(64),
    imageDigest: colours.blue.image,
    imageInput: colours.blue.input,
    homePeerOrdinal: 1,
    bootId: "cell-boot",
  };
  const cells: SlotIdentity[] = Array.from({ length: options.cells ?? 1 }, (_, index) =>
    index === 0
      ? cell
      : {
          ...cell,
          slotId: `runtime-cell-${index + 1}`,
          instanceId: "abcd"[index - 1]!.repeat(64),
          homePeerOrdinal: index + 1,
          bootId: `cell-${index + 1}-boot`,
        },
  );
  const resourcesKey = "runtime-fleet-v1:resources";
  type Resource = { target: SlotIdentity; identity: SlotIdentity; phase: string; active: number };
  /** Replaces one cell's row, leaving the others as they are. */
  const setCell = (slotId: string, row: (current: Resource) => Resource) =>
    storage.values.set(
      resourcesKey,
      (storage.values.get(resourcesKey) as Resource[]).map((current) =>
        current.target.slotId === slotId ? row(current) : current,
      ),
    );
  storage.afterCommit = (draft) => {
    const record = draft.get("runtime-fleet-v1:configuration") as { enabled?: boolean } | undefined;
    if (options.drainOnDisable && record?.enabled === false) storage.values.delete(resourcesKey);
    if (options.startCell !== false && record?.enabled && !draft.has(resourcesKey))
      // A cell starts on the image its colour runs now.
      storage.values.set(
        resourcesKey,
        cells.map((value) => {
          const started = {
            ...value,
            imageDigest: colours.blue.image,
            imageInput: colours.blue.input,
          };
          return { target: started, identity: started, phase: "ready", active: 0, lastUsedAt: 0 };
        }),
      );
  };
  const actions: string[] = [];
  const crashes: { kind?: string; onlyPool?: string; nonce: string; identity: SlotIdentity }[] = [];
  const retires: { operationId: string; go: string; key: string }[] = [];
  const checks: string[] = [];
  // What the cell's 8317 read returns to the next fleet-retire.
  const retireRead = {
    connections: 0 as number | null,
    leases: undefined as
      | { currentCalls: number; currentSockets: number; foreignSockets: number; unstamped: number }
      | undefined,
  };
  let restart = 0;
  let restarting = cell;
  const enabled = async () => (await configuration.inspect())?.enabled === true;
  const providerRequests: string[] = [];
  const providerSecret = {
    get: async () =>
      options.providerSecret === undefined ? "observation-token" : options.providerSecret,
  };
  // The real controller command handler over the real fleet configuration; only the slot layer is a stub.
  const fleet: HandoffFleet = {
    configure: (operationId, value) => configuration.configure(operationId, value),
    disable: (operationId, digest) => configuration.disable(operationId, digest),
    inspect: async (operationId) => {
      // After a kill: two reads show the cell gone, then a replacement boots in the same instance.
      if (restart > 0 && --restart === 0)
        setCell(restarting.slotId, (row) => ({
          ...row,
          identity: { ...restarting, bootId: `${restarting.bootId}-2` },
          phase: "ready",
        }));
      const permission = await configuration.inspect(operationId);
      return {
        permission,
        // As production's fleet inspect reports it (src/pool/runtime-fleet/production.ts).
        ...configuration.standing(operationId ? await configuration.inspect() : permission),
        resources: (await state.inspect()).map((row) => ({
          ...row,
          ...options.inspectedRow?.(row),
        })),
        bindings: currentBindings(),
        recentEnds: await state.recentEnds(),
      };
    },
    crash: async (command) => {
      crashes.push(command);
      const refused = await options.crashRefusal?.(command.identity);
      if (refused) throw refused;
      await storage.put(crashNonceKey(command.nonce), { command, status: "returned" });
      restarting = cells.find((value) => value.slotId === command.identity.slotId)!;
      setCell(restarting.slotId, (row) => ({ ...row, phase: "warming" }));
      restart = 3;
      return { signalled: true };
    },
    // The controller's own rules are src/pool/runtime-fleet-retire-row.test.ts's; this records the send
    // and leaves the row as the override does: count 0, then retired by upkeep.
    retireRow: async (operationId, go, key) => {
      retires.push({ operationId, go, key });
      const rows = (await state.inspect()).map((row) => ({ ...row, active: 0 }));
      storage.values.set("runtime-fleet-v1:resources", rows);
      return {
        operationId,
        go,
        key,
        ordinal: 1,
        ledger: 6,
        cell: 6,
        ledgerStillMs: 300_000,
        cellStillMs: 2_400_000,
        ledgerLowered: true,
        connections: retireRead.connections,
        unstamped: 6,
        foreignSockets: 0,
        // The real receipt names the slot; the lane must keep it out of its output.
        slot: cell.slotId,
      };
    },
    // The check reads the rows and writes nothing; its rules are runtime-fleet-retire-row.test.ts's.
    retireCheck: async (key) => {
      checks.push(key);
      const rows = await state.inspect();
      const row = rows[0];
      return row?.phase === "draining"
        ? {
            wouldProceed: true,
            refusal: null,
            matches: 1,
            key: "0".repeat(24),
            ordinal: 1,
            phase: row.phase,
            ledger: row.active,
            ledgerStillMs: 300_000,
            cell: row.active,
            cellStillMs: 2_400_000,
            leases: retireRead.leases ?? {
              currentCalls: 0,
              currentSockets: 0,
              foreignSockets: 0,
              unstamped: row.active,
            },
            connections: retireRead.connections,
            // The real record carries no slot either; this one does, so the lane's decode must drop it.
            slot: cell.slotId,
          }
        : {
            wouldProceed: false,
            refusal: "not_draining",
            matches: 1,
            phase: row?.phase ?? "none",
            connections: retireRead.connections,
          };
    },
    inspectCrash: async (_identity, nonce) => ({
      submission: (await storage.get(crashNonceKey(nonce))) ?? null,
      target: null,
    }),
    // Production's own provider-observe path; only the Cloudflare API host is moved to the fixture.
    observeProvider: async (target, signal) => {
      const original = globalThis.fetch;
      globalThis.fetch = (input, init) => {
        const url = String(input);
        if (!url.startsWith("https://api.cloudflare.com/")) return original(input, init);
        providerRequests.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
        return original(url.replace("https://api.cloudflare.com", cloudflare.origin), init);
      };
      try {
        return await observeBoundProvider(providerSecret, target, signal);
      } finally {
        globalThis.fetch = original;
      }
    },
  };
  // The real bookmark rules over a storage double that has the platform's recovery calls.
  const bookmarks = new StorageBookmarks({
    storage: storage as never,
    port: {
      current: async () => `0000002a-00000000-00000000-${"c".repeat(32)}`,
      forTime: async () => `00000005-00000000-00000000-${"c".repeat(32)}`,
      restoreOnNextSession: async () => `00000900-00000000-00000000-${"c".repeat(32)}`,
      abort: () => {},
    },
    afterReply: () => {},
  });
  const slots = {
    slots: {
      inspect: async () => ({
        selection: { epoch: 1, active: { target: primary, identity: primary, fenced: false } },
        policies: [],
        denials: [],
        digest: "f".repeat(64),
        controllerCode: code,
      }),
    },
    // A refused command logs the Home pool counters with it; this double has none to report.
    databasePool: () => null,
    // `inspect` reports the forced-restart clock and `recovery-reset` clears it; this double's is clean.
    recoveryState: async () => ({ restarts: [] }),
    // `inspect` reports how the last replaced primary ended; this double replaced none.
    primaryEnd: async () => null,
    lastRecovery: async () => options.lastRecovery ?? null,
    resetRecovery: async () => ({ restarts: [] }),
  } as unknown as Parameters<typeof handleRuntimeHandoff>[1];
  // Each connect is one session, as each production send opens its own bridge.
  const opened = { sessions: 0 };
  const connect: PoolOperationsTarget["connect"] = async () => {
    opened.sessions++;
    return {
      env: {
        POOL_OPERATIONS: {
          fetch: async (request: Request) => {
            const { envelope } = JSON.parse(await request.clone().text()) as { envelope: string };
            const opened = await openEnvelope(signingKey, runtimeHandoffCommandPrefix, envelope);
            const action = (opened as { action: string }).action;
            actions.push(action);
            const failure = options.handoffFailure?.(action);
            if (failure instanceof Error) throw failure;
            if (failure) return failure;
            // Marked as the pool's PoolOperations entrypoint marks them (src/pool/worker.ts).
            return throughController(
              runtimeHandoffPath,
              () =>
                handleRuntimeHandoff(
                  request,
                  slots,
                  code,
                  signingKey,
                  fleet,
                  undefined,
                  bookmarks,
                  undefined,
                  options.usageRollup === undefined ? undefined : async () => options.usageRollup,
                  options.captureHours === undefined ? undefined : async () => options.captureHours,
                ),
              () => {},
            );
          },
        },
      },
      dispose: async () => {},
    };
  };

  let turns = 0;
  /** How each model call was authorized: the lane's credential, never a bearer. */
  const modelCalls: { call: string; authorization: string | null; assertion: string | null }[] = [];
  /** Each device usage read and how it was authorized. */
  const usageReads: {
    path: string;
    assertion: string | null;
    authorization: string | null;
    sessions: number;
  }[] = [];
  const sessionOrder = new Map<string, number>();
  let ownerReads = 0;
  /** Every read of the pool's owner routes, with the authorization it carried. */
  const poolReads: { path: string; session: string | null; authorization: string | null }[] = [];
  const pool = await listen(async (request, body) => {
    const url = new URL(request.url!, "http://local");
    const path = url.pathname;
    if (path.startsWith("/pool/v1/") && path !== nativeUsagePath)
      poolReads.push({
        path,
        session: url.searchParams.get("session"),
        authorization: request.headers.authorization ?? null,
      });
    if (path === "/v1/models" || path === "/v1/chat/completions")
      modelCalls.push({
        call: `${request.method} ${path}`,
        authorization: request.headers.authorization ?? null,
        assertion: (request.headers[nativeModelHeader] as string | undefined) ?? null,
      });
    const isEnabled = await enabled();
    const boot = (index: number) =>
      options.boot?.(index, isEnabled) ?? (isEnabled ? "cell-boot" : "primary-boot");
    const headers = { "X-Signalbox-Pool-Boot": "primary-boot" };
    if (path === "/v1/models")
      return Response.json(
        { data: (options.models ?? ["model-a"]).map((id) => ({ id })) },
        { headers },
      );
    if (path === nativeUsagePath) {
      const ids = url.searchParams.getAll("session");
      usageReads.push({
        path: url.pathname + url.search,
        assertion: (request.headers[nativeModelHeader] as string | undefined) ?? null,
        authorization: request.headers.authorization ?? null,
        sessions: ids.length,
      });
      if (options.usageStatus) return new Response(null, { status: options.usageStatus });
      const sessions = ids.map((session) => {
        if (!sessionOrder.has(session)) sessionOrder.set(session, sessionOrder.size);
        const index = sessionOrder.get(session)!;
        return { session, complete: true, records: options.usage?.(index) ?? [ownRow(index)] };
      });
      return Response.json({ key: deviceKey, sessions });
    }
    if (path === "/pool/v1/pool")
      return Response.json({ isOwner: true, accounts: [{ id: "test-1" }, { id: "test-2" }] });
    if (path === "/pool/v1/usage" && options.ownerFailure?.(ownerReads++))
      return new Response(null, { status: 500 });
    if (path === "/pool/v1/usage")
      return Response.json({
        records: Array.from({ length: options.ownerRows ?? 1 }, () => ({
          id: crypto.randomUUID(),
          account: options.usageAccount ?? "test-1",
          status: "success",
          at: new Date().toISOString(),
        })),
      });
    if (path === "/v1/chat/completions") {
      const index = turns++;
      if (options.capped?.(index))
        return Response.json(
          {
            error: { message: "cap", type: "rate_limit_error", code: "user_period_limit_exceeded" },
          },
          { status: 429 },
        );
      const quota = options.quota?.((JSON.parse(body) as { model: string }).model);
      // Home's code as the message's prefix under the generic 429, as smoke-models.ts reads it.
      if (quota)
        return Response.json(
          {
            error:
              quota === "model_cooldown"
                ? { type: "rate_limit_error", code: quota, message: "model cooling down" }
                : {
                    type: "rate_limit_error",
                    code: "rate_limit_exceeded",
                    message: `${quota}: no account has funding for this model`,
                  },
          },
          { status: 429, headers },
        );
      const failing =
        typeof options.turnStatus === "function" ? options.turnStatus() : options.turnStatus;
      if (failing && isEnabled) return new Response(null, { status: failing });
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "OK" } }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "Content-Type": "text/event-stream", "X-Signalbox-Pool-Boot": boot(index) } },
      );
    }
    return new Response(null, { status: 404 });
  });

  const directory = await mkdtemp(join(tmpdir(), "pool-fleet-"));
  const deps = (runDirectory = directory): DispatchDependencies => ({
    cloudflare: { accountId, apiToken: "fixture-token", fetch, origin: cloudflare.origin },
    controller: (name) => ({
      accountId,
      worker: name,
      signingKey,
      code,
      connect,
      directory: runDirectory,
    }),
    acceptance: {
      client: new PoolAcceptanceClient({ origin: pool.origin, delay: async () => {} }),
      credential: async (method, path) => ({ [nativeModelHeader]: `assertion ${method} ${path}` }),
      // As in production: only the test pool's device ever holds an owner token.
      device: options.deviceOnly ? ("release" as const) : ("test" as const),
      ...(options.deviceOnly || options.otherIdentity
        ? {}
        : {
            pool: options.devicePool ?? testPool,
            access: { token: "pool-token", owner: "acceptance" },
          }),
    },
    sleep: async () => {},
    now: Date.now,
    log: () => {},
  });
  return {
    deps,
    modelCalls,
    turns: () => turns,
    usageReads,
    poolReads,
    actions,
    opened,
    crashes,
    retires,
    checks,
    retireRead,
    providerRequests,
    storage,
    configuration,
    cloudflareReads,
    directory,
    connect,
    code,
    signingKey,
    cloudflareOrigin: cloudflare.origin,
    close: async () => {
      for (const server of [cloudflare.server, pool.server] as Server[])
        await new Promise((done) => server.close(done));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
