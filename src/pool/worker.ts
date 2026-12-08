import peerProgram from "./home-peer-program.json" with { type: "json" };
import { stripModelLifetimeRequest } from "./model-lifetime-contract.ts";
import { historyImportCompletionPath } from "./model-history/import-completion-contract.ts";
import { historyUsageRollupPath } from "./model-history/usage-rollup-backfill.ts";
import {
  usageRollupAutoState,
  usageRollupInspect,
  usageRollupStuckPools,
  usageRollupTick,
} from "./model-history/usage-rollup-auto.ts";
import {
  captureHoursAutoState,
  captureHoursInspect,
  captureHoursStuckPools,
  captureHoursTick,
} from "./model-history/capture-hours-auto.ts";
import { logHistoryGap } from "./model-history/capture-gap.ts";
import { reportWhenDue } from "./reporting.ts";
import { UsageAccountLabels } from "./usage-account-labels.ts";
import { HomeDatabasePoolMonitor } from "./home-database-pool.ts";
import { handleUsageAccountLabel, usageAccountLabelPath } from "./usage-account-label-http.ts";
import { PoolChanges, publishPoolChanges } from "./change-revisions.ts";
import { poolChangesPath, readCommittedPoolChanges } from "./change-http.ts";
import { readPoolHistorySnapshot } from "./model-history/change-revisions.ts";
import { creditRoutingPaths, handleCreditRouting } from "./credit-routing-http.ts";
export { PoolRuntime, PoolRuntimeBlue, PoolRuntimeGreen } from "./runtime-do.worker.ts";
export { PoolHomePeer } from "./home-peer.worker.ts";
export { RouteGateway } from "../route/gateway.worker.ts";
import { routeAcquisition, type RouteGateway } from "../route/gateway.worker.ts";
import { routeAcquisitionPath } from "../route/acquisition-contract.ts";
export { PoolRoutePeer } from "../route/pool-peer.worker.ts";
import type { PoolRuntime } from "./runtime-do.worker.ts";
import { RuntimeHomePeerTransport } from "./home-peer.worker.ts";
import { handleHomePeerUpgrade, homePeerPath } from "./home-peer-transport.ts";
import { PoolRuntimeFleet, type FleetNamespace } from "./runtime-fleet/production.ts";
import { RuntimeProviderReader } from "./runtime-provider/read.ts";
import {
  primaryRetirementProvider,
  startupAbortProvider,
} from "./runtime-slots/provider-retirement.ts";
import { PoolAlarms } from "./alarms.ts";
import { PoolUpkeepTrace } from "./upkeep-trace.ts";
import { RuntimeHandoff, type HandoffEnvironment } from "./runtime-slots/integration.ts";
import { handleRuntimeHandoff } from "./runtime-slots/http.ts";
import { runtimeHandoffPath } from "./runtime-slots/handoff-command.ts";
import { throughController } from "./operations-call.ts";
import { slotSelectionKey } from "./runtime-slots/storage.ts";
import { deploymentReadinessPath, handleDeploymentReadiness } from "./deployment-readiness.ts";
import { poolWorkerRevision } from "../../.upstream/apps/hosted/server/src/implementation/pool-worker-revision.ts";
import { installNativePolicy } from "./native-policy-install.ts";
import { handleRemovalIntent, removalIntentPath } from "./removal-intent.ts";
import { pricedSummary } from "./model-history/priced-summary.ts";
import { publishAccountObservations } from "./account-observation-publish.ts";
import { appUsage } from "./model-history/app-usage.ts";
import { AppModels } from "./app-models.ts";
import { appModelPath } from "./app-model-contract.ts";
import { appAttributionReady } from "./model-history/schema.ts";
import type { ModelIdentity } from "./model-membership.ts";
import { accountMirrorPath, handleAccountKeyMirror } from "./account-key-mirror.ts";
import { RouteAssignments } from "./route-assignments.ts";
import { routeResolver } from "./route-resolver.ts";
import { routeSafeAnswer } from "./route-refusal.ts";
import { RouteReadings, gatewayReader } from "./route-reading.ts";
import { installRoutePeer, servingImage } from "./route-peer-intercept.ts";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { captureProduct, type ProductEvent, type TelemetryEnv } from "../telemetry/product.ts";
import type { ProductEventCallback } from "../setup/product-events.ts";
import { isControlPath } from "../../apps/pool/contract.ts";
import { PoolControl } from "./attribution.ts";
import { HomeClient } from "./control.ts";
import { ComputerHome } from "./computer-home.ts";
import { RuntimeCandidateProbe, candidateProbeHeader } from "./runtime-slots/candidate-probe.ts";
import { Computers } from "./computers.ts";
import { accessPath } from "./access-contract.ts";
import { requirePoolUse } from "./authorization.ts";
import { isPoolAcquisitionPath } from "./connection-policy.ts";
import { requireActivePoolOrganization } from "./organization-access.ts";
import { failureResponse, unavailable } from "./json.ts";
import { pendingFields } from "./pending-failure.ts";
import { isPublicModelPath, PoolLifecycle, poolPort } from "./lifecycle.ts";
import { nativeControlPath, nativeModelHeader, nativeSessionPath } from "./native-contract.ts";
import { nativeUsagePath } from "./native-usage-contract.ts";
import { nativeResponse, nativeSession, nativeControlPair } from "./native-response.worker.ts";
import { hasActiveHomeApiKey, homeApiKeyCandidates, type HomeApiKeyLookup } from "./model-auth.ts";
import { PriceUpkeep } from "./prices.ts";
import { OverviewPrices } from "./overview-prices.ts";
import { PlanAllowances } from "./allowances/registry.ts";
import { managedCapPath, managedUsagePath, PoolUsage, summaryPath } from "./pool-usage.ts";
import { timePoolRead } from "./read-timing.ts";
import { inventoryCron, reportPoolInventory } from "./inventory.ts";
import { probePool, type ProbeRuntimeIdentity } from "./availability.ts";
import { availabilityCron, validProbeTarget } from "./availability-config.ts";
import { availabilityRuntime } from "./availability-runtime.ts";
import { runAvailabilityProbe } from "./availability-schedule.ts";
import { watchRunningContainer } from "./runtime-slots/container-end.ts";
import { AvailabilityEpisodes, type AvailabilityEpisode } from "./availability-episode.ts";
import { observeAutomaticPool } from "./automatic-observation.ts";
import { automaticRecoveryAuthority } from "./automatic-authority.ts";
import { reportPoolStorage } from "./inventory-storage.ts";
import { migrateCodexWebSockets, type CodexWebSocketPlan } from "./codex-websockets.ts";
import { withHistoryDatabase } from "./model-history/database.ts";
import { runModelHistoryPass, type ModelHistoryPass } from "./model-history/pass.ts";
import type { HistoryDatabase } from "./model-history/schema.ts";
import { handleModelHistory, modelHistoryPath } from "./model-history/http.ts";
import {
  handleUsageSeries,
  lastSuccessAtPath,
  poolOverviewPath,
  poolPersonalOverviewPath,
  poolUsageSeriesPath,
  poolUsageSummaryPath,
} from "./model-history/series-http.ts";
import {
  handleModelHistoryOperation,
  historyBackfillPath,
  historySchemaCatalogPath,
  historyJournalActivationPath,
} from "./model-history/operator.ts";
import { handleUsageImport, modelImportPath } from "./model-history/import-http.ts";
import { handleOwnerUsageImport, ownerModelImportPath } from "./model-history/import-owner-http.ts";
import { importAccountTargets } from "./model-history/import-account-targets.ts";
import { handleSelfUsageImport, selfModelImportPath } from "./model-history/self-import-http.ts";
import type { SentryEnv } from "../telemetry/sentry-target.ts";
import { NativeMemberships } from "./membership.ts";
import {
  membershipPath,
  membershipRefreshMs,
  type NativeMembershipPolicy,
} from "./membership-contract.ts";
import { readNativeMembership } from "./membership-read.ts";
import { HomeMembership } from "./home-membership.ts";
import { accountAcquisitionPath } from "./account-acquisition-contract.ts";
import { NativeStreams } from "./native-streams.ts";
import { createPoolLifecycle } from "./runtime.worker.ts";
import { admitModelCall, forwardPoolRequest } from "./forward.worker.ts";
import { poolArrival, stampPoolReceive, type PoolArrival } from "./pool-arrival.ts";
import { unknownPlacement, unplaced } from "./runtime-placement.worker.ts";
import { startPoolRequestEvent } from "../telemetry/pool-request.ts";
import { pageTemplate } from "../telemetry/privacy.ts";
import { endpointMetadata } from "./model-history/record.ts";
import { RuntimeProtection } from "./runtime-protection.ts";
import { readRuntimeHealth } from "./runtime-health.ts";
import { containerAnswer } from "./controller-unsent.ts";
import { readinessReadMs, runtimeStatusReadMs } from "./runtime-slots/forced-restart-timing.ts";
import { captureAllowanceExpiry, captureError } from "../telemetry/sentry.ts";
import { brand } from "../../brand.ts";
import { productionOpsRelease } from "../../.upstream/apps/hosted/cloud/src/implementation/production-ops-release.ts";
import { importRemovalPath } from "./import-removal/contract.ts";
import { importCompletionOpsPath } from "./model-history/import-completion-ops-paths.ts";
import { handleImportCompletionOps } from "./model-history/import-completion-ops.ts";
import { ImportRemoval } from "./import-removal/operation.ts";
import { handleImportRemoval } from "./import-removal/http.ts";
import { removalSnapshot } from "./import-removal/snapshot.ts";
import {
  handleRuntimeRecovery,
  RecoveryRefused,
  RuntimeRecovery,
  runtimeRecoveryPath,
} from "./runtime-recovery.ts";
import { poolRelease, poolReleasePath } from "./release.ts";
import { historyTrafficPath } from "./model-history/traffic.ts";
import type { BulkUsageImport } from "./model-history/bulk-do.worker.ts";
import { routeBulkImport } from "./model-history/bulk-http.ts";
import { bulkImportPath } from "./model-history/bulk-contract.ts";
import { readReliabilityInSession } from "./model-history/reliability-session.ts";
import { reliabilityFailure } from "./model-history/reliability-read-failure.ts";
import { capturedReliability, recordReliability } from "./reliability-cadence.ts";
import { controllerInstanceEnded, fetchController } from "./controller-reset.ts";
import { detachFromCaller, followsCaller } from "./caller-signal.ts";
import { isolate } from "./isolate.ts";
import { routerResume, routerResumePath } from "./router-resume.ts";
import {
  CodeHandover,
  decodeControllerCode,
  HandoverCount,
  handoverRefusal,
} from "./code-handover.ts";
import { resumeGone, resumeRoute, toLayer, type StreamResumeInput } from "./stream-resume.ts";
import { governedResume } from "./resume-admission.worker.ts";
import { boundedLog } from "./bounded-log.ts";
import { resumedTerminal } from "./terminal-recording.worker.ts";
import { StorageBookmarks } from "./storage-bookmark.ts";

export interface PoolEnvironment extends TelemetryEnv, SentryEnv, HandoffEnvironment {
  PoolContainer: DurableObjectNamespace<PoolContainer>;
  PoolRuntime?: DurableObjectNamespace<PoolRuntime>;
  PoolRuntimeBlue?: DurableObjectNamespace<PoolRuntime>;
  PoolRuntimeGreen?: DurableObjectNamespace<PoolRuntime>;
  /** The per-route gateway; absent until its class is declared (src/route/deployment.ts). */
  RouteGateway?: DurableObjectNamespace<RouteGateway>;
  POOL_BLUE_APPLICATION_ID?: string;
  POOL_BLUE_IMAGE_HASH?: string;
  POOL_GREEN_APPLICATION_ID?: string;
  POOL_GREEN_IMAGE_HASH?: string;
  POOL_PROVIDER_OBSERVATION_TOKEN?: { get(): Promise<string | null> };
  BulkUsageImport?: DurableObjectNamespace<BulkUsageImport>;
  UsageImportArtifacts?: R2Bucket;
  POOL_DATABASE_URL: string;
  POOL_AUTH_DATABASE?: Hyperdrive;
  POOL_MANAGEMENT_KEY: string;
  POOL_APP_SIGNING_KEY: string;
  POOL_APP_SIGNING_KEY_PREVIOUS?: string;
  POOL_CLAUDE_QUOTA_DIAGNOSTIC?: string;
  POOL_IMAGE_HASH: string;
  POOL_DESIRED_IMAGE_INPUT?: string;
  POOL_DEPLOYMENT_KEY?: string;
  POOL_MODEL_HISTORY_ENABLED?: string;
  POOL_AVAILABILITY_TARGET?: string;
  POOL_AUTOMATIC_RECOVERY_TARGET?: string;
  TOOLS_SERVICE: Fetcher;
}

let controllerConstructions = 0;

export class PoolContainer extends DurableObject<PoolEnvironment> {
  private lifecycle: Promise<PoolLifecycle>;
  private handoff: RuntimeHandoff;
  private fleet: PoolRuntimeFleet;
  private peers: RuntimeHomePeerTransport;
  private alarms: PoolAlarms;
  private homeUpkeepTask?: Promise<void>;
  private modelHistoryTask?: Promise<void>;
  private alarmInFlight = false;
  private control: PoolControl;
  private mirrorHome: HomeClient;
  private routes: RouteAssignments;
  private homeDatabasePool: HomeDatabasePoolMonitor;
  private computers: Computers;
  private appModels: AppModels;
  private candidateProbe: RuntimeCandidateProbe;
  private prices: PriceUpkeep;
  private overviewPrices: OverviewPrices;
  private usage: PoolUsage;
  private usageAccountLabels: UsageAccountLabels;
  private allowances: PlanAllowances;
  private managementReadyUntil = 0;
  private managementWarming?: Promise<void>;
  private memberships: NativeMemberships;
  private modelStreams = new NativeStreams();
  private handover: CodeHandover;
  private handoverCount = new HandoverCount();
  private handoffsInFlight = 0;
  private protection: RuntimeProtection;
  private importRemoval: ImportRemoval;
  private recovery: RuntimeRecovery;
  private changes: PoolChanges;
  private bookmarks: StorageBookmarks;

  constructor(ctx: DurableObjectState, env: PoolEnvironment) {
    super(ctx, env);
    // A new isolate means the platform replaced it; a later construction in one rebuilt the object.
    const controllerIsolate = isolate();
    console.info("POOL_CONTROLLER_INSTANCE", {
      at: Date.now(),
      isolate: controllerIsolate.id,
      isolateAgeMs: Date.now() - controllerIsolate.startedAt,
      construction: ++controllerConstructions,
      containerRunning: ctx.container?.running ?? null,
    });
    watchRunningContainer(ctx);
    this.bookmarks = new StorageBookmarks({
      storage: ctx.storage,
      port: {
        current: () => ctx.storage.getCurrentBookmark(),
        forTime: (at) => ctx.storage.getBookmarkForTime(at),
        restoreOnNextSession: (bookmark) => ctx.storage.onNextSessionRestoreBookmark(bookmark),
        abort: () => ctx.abort("storage restore"),
      },
      // The caller needs the undo bookmark, so the session ends just after the reply leaves.
      afterReply: (work) => {
        setTimeout(work, 250);
      },
    });
    this.handover = new CodeHandover({
      own: { candidate: productionOpsRelease, workerInput: poolWorkerRevision },
      storage: ctx.storage,
      inFlight: () => this.handoverCount.active,
      busy: () =>
        this.alarmInFlight ||
        this.homeUpkeepTask !== undefined ||
        this.modelHistoryTask !== undefined ||
        this.handoffsInFlight > 0,
      abort: (reason) => ctx.abort(reason),
      defer: (work) => ctx.waitUntil(work.catch(() => console.error("POOL_CODE_HANDOVER_PENDING"))),
    });
    this.usageAccountLabels = new UsageAccountLabels(ctx.storage);
    this.changes = new PoolChanges(
      ctx.storage,
      (changes) => publishPoolChanges(env.TOOLS_SERVICE, env.POOL_APP_SIGNING_KEY, changes),
      () =>
        ctx.waitUntil(this.changes.deliver().catch(() => console.error("POOL_CHANGES_PENDING"))),
    );
    this.alarms = new PoolAlarms(ctx.storage);
    this.peers = new RuntimeHomePeerTransport(ctx, env.POOL_DEPLOYMENT_KEY ?? "", (identity) =>
      this.handoff.peerHealth(identity),
    );
    this.handoff = new RuntimeHandoff(
      ctx,
      env,
      { candidate: productionOpsRelease, workerInput: poolWorkerRevision },
      {
        wrap: nativeResponse,
        retirementProvider: primaryRetirementProvider(
          new RuntimeProviderReader(env.POOL_PROVIDER_OBSERVATION_TOKEN),
        ),
        startupAbsence: startupAbortProvider(
          new RuntimeProviderReader(env.POOL_PROVIDER_OBSERVATION_TOKEN),
        ),
        selectedChanged: () => this.alarms.schedule("fleet", Date.now() + 2_000),
        // Reading Home inside active-health would spend the lease that release tooling times.
        databasePool: () => this.homeDatabasePool.observation(),
        recovery: {
          provider: new RuntimeProviderReader(env.POOL_PROVIDER_OBSERVATION_TOKEN),
          beforeCommit: (previous, next, transaction) =>
            this.fleet.configuration.recoverPrimary(previous, next, transaction),
          afterCommit: async (identity, fingerprint) => {
            if (
              identity.instanceId === ctx.id.toString() &&
              identity.applicationId === env.POOL_CONTAINER_APPLICATION_ID
            )
              await this.handoff.bootstrapPeer(
                {
                  operationId: `recovery-${identity.bootId}`,
                  identity,
                  configurationFingerprint: fingerprint,
                  sourceSha: peerProgram.sourceSha,
                },
                AbortSignal.timeout(2_000),
              );
            await this.memberships.readAll();
          },
        },
        beforeStage: (target, transaction) => this.fleet.stagePrimary(target, transaction),
        beforePromote: async (intent, transaction) => {
          if (await this.fleet.configuration.inspect(undefined, transaction))
            await this.candidateProbe.assertPromotion(intent, transaction);
          await this.fleet.promotePrimary(intent, transaction);
        },
        endpoint: {
          controlPair: nativeControlPair,
          beforeBootstrap: (identity) => this.peers.configure({ kind: "legacy", identity }),
        },
        ...(env.PoolRuntime || env.PoolRuntimeBlue
          ? {
              remote: (target) => {
                const binding = this.fleetNamespaces().find(
                  (value) => value.applicationId === target.applicationId,
                );
                if (binding) return binding.endpoint(target);
                if (!env.PoolRuntime || target.applicationId !== env.POOL_RUNTIME_APPLICATION_ID)
                  throw new Error("Pool runtime application is not bound");
                const namespace = env.PoolRuntime.jurisdiction("eu");
                return namespace.get(namespace.idFromString(target.instanceId));
              },
            }
          : {}),
      },
    );
    this.fleet = new PoolRuntimeFleet({
      ctx,
      env,
      code: { candidate: productionOpsRelease, workerInput: poolWorkerRevision },
      handoff: this.handoff,
      namespaces: () => this.fleetNamespaces(),
      provider: new RuntimeProviderReader(env.POOL_PROVIDER_OBSERVATION_TOKEN),
      currentRequests: () => this.modelStreams.active,
      handingOver: () => this.handover.draining,
      wrap: nativeResponse,
      schedule: (at) => this.alarms.schedule("fleet", at),
      legacyPeers: {
        homePeerSource: (target) => this.peers.source(target),
        assertHomePeer: (source) => this.peers.assert(source),
        fetch: (request) =>
          handleHomePeerUpgrade(request, { open: (source) => this.peers.open(source) }),
      },
    });
    ctx.waitUntil(this.peers.restore().catch(() => {}));
    // The controller's own container reaches its routes too, not only the fleet cells.
    ctx.waitUntil(installRoutePeer(ctx, ctx.id.toString()));
    this.lifecycle = createPoolLifecycle(ctx, env, undefined, (at) =>
      this.alarms.schedule("home", at),
    );
    this.recovery = new RuntimeRecovery(
      {
        get instanceId() {
          return ctx.id.toString();
        },
        imageHash: env.POOL_IMAGE_HASH,
        release: productionOpsRelease,
        running: () => ctx.container?.running ?? false,
        status: () => {
          if (!ctx.container) throw new Error("Pool container unavailable");
          return readRuntimeHealth(
            ctx.container.getTcpPort(8318),
            env.POOL_MANAGEMENT_KEY,
            AbortSignal.timeout(runtimeStatusReadMs),
          );
        },
        restart: (beforeStop) =>
          this.handoff.recover(async () => {
            this.managementReadyUntil = 0;
            return (await this.lifecycle).restart(beforeStop);
          }),
      },
      ctx.storage,
      Date.now,
      automaticRecoveryAuthority(ctx.storage, env.POOL_AUTOMATIC_RECOVERY_TARGET, (pool) =>
        this.automaticRecoveryCondition(pool),
      ),
    );
    this.protection = new RuntimeProtection(this.modelStreams, {
      check: async (signal) => {
        const selected = await this.handoff.status(signal);
        if (selected) return selected;
        if (!ctx.container) throw new Error("Pool container unavailable");
        return readRuntimeHealth(ctx.container.getTcpPort(8318), env.POOL_MANAGEMENT_KEY, signal);
      },
      defer: (work) => ctx.waitUntil(work),
      unavailable: (count, diagnostic) => {
        console.error(
          diagnostic.action === "closed"
            ? "POOL_ACTIVE_STREAMS_CLOSED"
            : "POOL_RUNTIME_PROTECTION_UNAVAILABLE",
          {
            code: "pool_protection_unavailable",
            count,
            ...diagnostic,
            homeDatabasePool: this.homeDatabasePool.observation(),
          },
        );
        ctx.waitUntil(captureError(env, "pool_failure", "/v1"));
      },
    });
    const onProductEvent: ProductEventCallback = (event: ProductEvent, accountId: string) => {
      ctx.waitUntil(captureProduct(env, event, accountId));
    };
    const home = async (path: string, init?: RequestInit) => {
      const request = new Request(new URL(path, "http://pool"), init);
      return this.handoff.forward(request, 8327, undefined, async (forwarded, prepared) => {
        if (!env.POOL_MANAGEMENT_KEY) throw new Error("Pool management key is missing");
        forwarded.signal.throwIfAborted();
        await this.legacyManagementReady();
        forwarded.signal.throwIfAborted();
        if (!ctx.container) throw new Error("Pool container unavailable");
        const headers = new Headers(forwarded.headers);
        headers.set("X-Management-Key", env.POOL_MANAGEMENT_KEY);
        prepared();
        return ctx.container.getTcpPort(8327).fetch(new Request(forwarded, { headers }));
      });
    };
    this.mirrorHome = new HomeClient(home, Date.now, () => this.control.invalidateViews());
    this.routes = new RouteAssignments(ctx.storage, routeResolver(env), this.mirrorHome);
    this.homeDatabasePool = new HomeDatabasePoolMonitor((signal) =>
      this.mirrorHome.data("/capabilities", { signal }),
    );
    this.candidateProbe = new RuntimeCandidateProbe({
      storage: ctx.storage,
      slots: this.handoff.storage,
      code: { candidate: productionOpsRelease, workerInput: poolWorkerRevision },
      secret: env.POOL_DEPLOYMENT_KEY ?? "",
      home: new ComputerHome(this.mirrorHome),
      schedule: (at) => this.alarms.schedule("home", at),
      forward: (request, identity, pool, beforeDispatch) =>
        this.handoff.forwardCandidate(request, identity, pool, beforeDispatch),
    });
    this.overviewPrices = new OverviewPrices(this.mirrorHome, this.changes.storage);
    const gateway = env.RouteGateway?.jurisdiction("eu");
    const readings = new RouteReadings(gateway && gatewayReader(gateway));
    this.control = new PoolControl(ctx.storage, {
      nativeMembership: (pool, organization) =>
        readNativeMembership(env.TOOLS_SERVICE, env.POOL_APP_SIGNING_KEY, pool, organization),
      // The control path's gate ran memberships.ensure just before; its read is the view's too.
      nativeIdentities: (pool) => this.memberships.identities(pool),
      signingKey: env.POOL_APP_SIGNING_KEY,
      previousSigningKey: env.POOL_APP_SIGNING_KEY_PREVIOUS,
      audience: (pool) => this.computers.audience(pool),
      defer: (work) => ctx.waitUntil(work),
      home,
      onProductEvent,
      routeRefusals: {
        refusesUse: (reference, provider) => this.routes.refusesUse(reference, provider),
        markRefused: (reference, refused) => this.routes.markRefused(reference, refused),
        refusedReferences: () => this.routes.refusedReferences(),
      },
      signInRoutes: {
        beginSignIn: (session, route) => this.routes.beginSignIn(session, route),
        settleSignIn: (session, references) => this.routes.settleSignIn(session, references),
        settleRuleless: (references) => this.routes.settleRuleless(references),
        servingImage: async () =>
          servingImage(env.POOL_IMAGE_HASH, await ctx.storage.get(slotSelectionKey)),
      },
      // Without a gateway binding there is no reading at all, so the pool view omits `route`.
      ...(gateway && {
        route: async (owner: string, accounts: readonly { id: string; label: string }[]) => {
          const order = [...accounts].sort((a, b) => a.label.localeCompare(b.label));
          const routeId = await this.routes.ownRoute(
            owner,
            order.map((account) => account.id),
          );
          return routeId ? readings.read(routeId, owner) : null;
        },
      }),
    });
    this.prices = new PriceUpkeep(
      new HomeClient(home, Date.now, () => this.control.invalidateViews()),
      ctx.storage,
    );
    this.allowances = new PlanAllowances(ctx.storage);
    this.usage = new PoolUsage({
      allowances: this.allowances,
      storage: this.changes.storage,
      client: new HomeClient(home, Date.now, () => this.control.invalidateViews()),
      signingKey: env.POOL_APP_SIGNING_KEY,
      previousSigningKey: env.POOL_APP_SIGNING_KEY_PREVIOUS,
      audience: (pool) => this.computers.audience(pool),
      defer: (work) => ctx.waitUntil(work),
      collection: this.control.collection,
      officialSummary: (input) =>
        withHistoryDatabase(env.POOL_AUTH_DATABASE?.connectionString, (db) =>
          pricedSummary(db, input, (targets) => this.overviewPrices.read(targets)),
        ),
      appUsage: (input) =>
        env.POOL_MODEL_HISTORY_ENABLED !== "true"
          ? Promise.resolve(undefined)
          : withHistoryDatabase(env.POOL_AUTH_DATABASE?.connectionString, (db) =>
              appUsage(db, input),
            ),
      permissions: (pool, user) => this.computers.permissions(pool, user),
    });
    this.computers = new Computers({
      retirePool: (pool, at) => this.memberships.retire(pool, at),
      personDeleted: () => this.memberships.due(),
      storage: ctx.storage,
      home: new ComputerHome(
        new HomeClient(home, Date.now, () => this.control.invalidateViews()),
        onProductEvent,
      ),
      signingKey: env.POOL_APP_SIGNING_KEY,
      previousSigningKey: env.POOL_APP_SIGNING_KEY_PREVIOUS,
      onProductEvent,
      usage: this.usage,
    });
    this.appModels = new AppModels({
      storage: ctx.storage,
      home: new ComputerHome(this.mirrorHome),
      signingKey: env.POOL_APP_SIGNING_KEY,
      previousSigningKey: env.POOL_APP_SIGNING_KEY_PREVIOUS,
      now: () => Date.now(),
      schedule: (at) => this.alarms.schedule("home", at),
      ready: () =>
        env.POOL_MODEL_HISTORY_ENABLED !== "true"
          ? Promise.resolve(false)
          : withHistoryDatabase(
              env.POOL_AUTH_DATABASE?.connectionString,
              async (db) =>
                (await appAttributionReady(db)) &&
                (await db.query("SELECT 1 FROM basalt_model_history_cursor LIMIT 1")).rows.length >
                  0,
            ),
      forward: (request, identity) => this.forward(request, identity),
    });
    const membership = new HomeMembership(
      new HomeClient(home, Date.now, () => this.control.invalidateViews()),
    );
    const organizations = new Map<string, string>();
    this.memberships = new NativeMemberships({
      storage: ctx.storage,
      signingKey: env.POOL_APP_SIGNING_KEY,
      previousSigningKey: env.POOL_APP_SIGNING_KEY_PREVIOUS,
      read: (pool, organization) => {
        organizations.set(pool, organization);
        return readNativeMembership(
          env.TOOLS_SERVICE,
          env.POOL_APP_SIGNING_KEY,
          pool,
          organization,
        );
      },
      actual: (pool) => membership.actual(pool),
      invalidateView: (pool) => this.control.invalidateViews(pool),
      // New members are routed before Home's channel membership lets them serve. A repair waits
      // for routing at most its own capped step plus 2 s in the queue, and when its turn is late,
      // for the holds of its unplaced new members; policy installs never do.
      reconcile: async (pool, accounts) => {
        const organization = organizations.get(pool);
        if (organization === undefined) throw new Error("Pool organization unknown");
        await this.routes.prepare({ pool, organization }, accounts);
        await membership.reconcile(pool, accounts);
      },
      install: async (policy) => {
        await Promise.all([this.fleet.install(policy), this.installPrimaryMembership(policy)]);
      },
      abort: (pool) => {
        this.fleet.abortPool(pool);
        this.handoff.abortPool(pool);
        this.modelStreams.abortPool(pool);
        this.computers.abortPool(pool);
      },
      schedule: (at) => this.alarms.schedule("home", at),
    });
    const database = new URL(env.POOL_DATABASE_URL);
    this.importRemoval = new ImportRemoval({
      read: (selection) =>
        withHistoryDatabase(env.POOL_AUTH_DATABASE?.connectionString, (db) =>
          removalSnapshot(db, selection),
        ),
      ready: () => this.managementReady(),
      home: (path, init) => this.mirrorHome.response(path, init),
      storage: ctx.storage,
      secret: env.POOL_APP_SIGNING_KEY,
      release: productionOpsRelease,
      databaseOrigin: `${database.hostname}:${database.port || "5432"}${database.pathname}`,
    });
    // The first event after a code update or eviction runs here, before any alarm could. Last, so
    // an object that can't construct arms nothing.
    this.ensureAlarm();
  }

  private managementReady(): Promise<void> {
    return this.handoff.ready(() => this.legacyManagementReady());
  }
  private async installPrimaryMembership(policy: NativeMembershipPolicy) {
    if (await this.handoff.selected()) return this.handoff.slots.install(policy);
    const container = this.ctx.container;
    if (!container) return unavailable();
    // Dirty canonical authority vetoes model use before a stopped runtime is warmed outside the writer ACK.
    if (!container.running && policy.dirty) return;
    await installNativePolicy(
      container,
      {
        signingKey: this.env.POOL_APP_SIGNING_KEY,
        managementKey: this.env.POOL_MANAGEMENT_KEY,
      },
      policy,
    );
  }
  private fleetNamespaces(): readonly FleetNamespace[] {
    const binding = (
      color: "blue" | "green",
      value: DurableObjectNamespace<PoolRuntime> | undefined,
      applicationId: string | undefined,
      imageInput: string | undefined,
    ): FleetNamespace[] => {
      if (!value || !applicationId || !imageInput) return [];
      const namespace = value.jurisdiction("eu");
      return [
        {
          color,
          applicationId,
          imageInput,
          instanceId: (name) => namespace.idFromName(name).toString(),
          endpoint: (target) => namespace.get(namespace.idFromString(target.instanceId)),
        },
      ];
    };
    return [
      ...binding(
        "blue",
        this.env.PoolRuntimeBlue,
        this.env.POOL_BLUE_APPLICATION_ID,
        this.env.POOL_BLUE_IMAGE_HASH,
      ),
      ...binding(
        "green",
        this.env.PoolRuntimeGreen,
        this.env.POOL_GREEN_APPLICATION_ID,
        this.env.POOL_GREEN_IMAGE_HASH,
      ),
    ];
  }
  private async legacyManagementReady(): Promise<void> {
    const container = this.ctx.container;
    if (container?.running && Date.now() < this.managementReadyUntil) return;
    if (!this.managementWarming) {
      this.managementWarming = (async () => {
        await timePoolRead("readiness", async () => (await this.lifecycle).warm());
        this.managementReadyUntil = Date.now() + 30_000;
      })().finally(() => {
        this.managementWarming = undefined;
      });
    }
    return this.managementWarming;
  }

  async availabilityProbe(pool: string, includeRuntime = false) {
    this.ensureAlarm();
    const selected = await this.handoff.selected();
    const identity: ProbeRuntimeIdentity = {
      source: selected ? "selected" : "legacy",
      running: selected ? null : (this.ctx.container?.running ?? false),
      applicationVersion: selected?.applicationVersion ?? null,
      bootId: null,
      expectedBootId: selected?.bootId ?? null,
      imageInput: selected?.imageInput ?? this.env.POOL_IMAGE_HASH,
    };
    const observed = (status: { boot_id: string }) => {
      identity.bootId = status.boot_id;
      identity.running = true;
    };
    const complete = (result: Awaited<ReturnType<typeof probePool>>) =>
      includeRuntime ? { ...result, runtime: identity } : result;
    if (selected) {
      const runtime = availabilityRuntime(
        {
          running: true,
          getTcpPort: (port) => ({
            fetch: (input, init) => {
              if (port !== 8318 && port !== 8327) throw new Error("Invalid probe port");
              return this.handoff.probeFetch(new Request(input, init), port);
            },
          }),
        },
        this.env.POOL_MANAGEMENT_KEY,
        this.env.POOL_APP_SIGNING_KEY,
        observed,
      );
      return complete(
        await probePool(pool, {
          ...runtime,
          native: (policy, signal) => this.handoff.probeNative(policy, signal),
          membership: (target) => this.memberships.inspect(target),
        }),
      );
    }
    return complete(
      await probePool(pool, {
        ...availabilityRuntime(
          this.ctx.container,
          this.env.POOL_MANAGEMENT_KEY,
          this.env.POOL_APP_SIGNING_KEY,
          observed,
        ),
        membership: (target) => this.memberships.inspect(target),
      }),
    );
  }

  private async automaticRecoveryCondition(pool: string) {
    if (await this.handoff.selected()) return "unknown" as const;
    return observeAutomaticPool(pool, {
      ...availabilityRuntime(
        this.ctx.container,
        this.env.POOL_MANAGEMENT_KEY,
        this.env.POOL_APP_SIGNING_KEY,
      ),
      membership: (target) => this.memberships.inspect(target),
    });
  }

  /** Where the pool's own usage rollup backfill is: its last tick, stop, pause and stuck hour. */
  usageRollupAutoState() {
    return usageRollupAutoState(this.ctx.storage);
  }
  /** Where the pool's own capture-hour counts are: last tick, stop, pause and stuck hour. */
  captureHoursAutoState() {
    return captureHoursAutoState(this.ctx.storage);
  }
  /** The minute check's failures already reported, so a continuing one is reported once. */
  availabilityEpisode() {
    return new AvailabilityEpisodes(this.ctx.storage).read();
  }
  recordAvailabilityEpisode(episode: AvailabilityEpisode) {
    return new AvailabilityEpisodes(this.ctx.storage).write(episode);
  }
  /** The minute check-in's request reliability, computed once per five-minute capture. */
  async reliabilitySlo(pool: string) {
    return capturedReliability(this.ctx.storage, pool, (now) => {
      if (this.env.POOL_MODEL_HISTORY_ENABLED !== "true")
        throw new Error("Model request history is disabled");
      return readReliabilityInSession(this.env.POOL_AUTH_DATABASE?.connectionString, pool, now);
    });
  }

  async automaticRecoveryObservation(pool: string) {
    if (await this.handoff.selected()) throw new RecoveryRefused(409);
    const [runtime, condition] = await Promise.all([
      this.recovery.inspect(),
      this.automaticRecoveryCondition(pool),
    ]);
    return { enabled: this.env.POOL_AUTOMATIC_RECOVERY_TARGET === pool, runtime, condition };
  }

  async alarm() {
    const trace = new PoolUpkeepTrace("alarm");
    this.alarmInFlight = true;
    try {
      await this.upkeepAlarm(trace);
    } finally {
      this.alarmInFlight = false;
    }
  }
  private async upkeepAlarm(trace: PoolUpkeepTrace<"alarm">) {
    await trace.pass("alarm", async () => {
      trace.observe(await this.alarms.inspect());
      const due = await this.alarms.take();
      trace.observe({ homeDue: due.home, fleetDue: due.fleet });
      try {
        if (due.fleet)
          await trace
            .run("fleet", () => this.fleet.upkeep(trace))
            .catch(() => console.error("POOL_RUNTIME_FLEET_UPKEEP_PENDING"));
        if (due.home) this.deferHomeUpkeep();
      } finally {
        await trace.run("rearm", async () => {
          await this.restoreDeadlines().catch(() => console.error("POOL_ALARM_RESTORE_PENDING"));
          await this.alarms.rearm();
        });
        const next = await this.alarms.inspect();
        trace.observe({
          nextHomeDeadline: next.homeDeadline,
          nextFleetDeadline: next.fleetDeadline,
          nextNativeDeadline: next.nativeDeadline,
        });
      }
    });
  }
  private deferHomeUpkeep() {
    const trace = new PoolUpkeepTrace("home");
    if (this.homeUpkeepTask) {
      // The native lease lasts 12 s and a held Home pass reaches its renewal only once, so every
      // Home deadline renews beside it; a renewal already running is joined, never started twice.
      this.ctx.waitUntil(
        trace
          .pass("home_shared", () => trace.run("memberships", () => this.memberships.tick()))
          .catch(() => console.error("POOL_MEMBERSHIP_RENEWAL_PENDING")),
      );
      // The alarm consumed this deadline; retain a wake-up even if the shared task has already scheduled its next pass.
      this.ctx.waitUntil(
        this.alarms
          .schedule("home", Date.now() + membershipRefreshMs)
          .catch(() => console.error("POOL_HOME_UPKEEP_REARM_PENDING")),
      );
      return;
    }
    // A native alarm waits for its handler, while waitUntil keeps Home work alive without blocking the next fleet alarm.
    const work = trace
      .pass("home", () => this.homeUpkeep(trace))
      .catch(async (error: unknown) => {
        console.error("POOL_HOME_UPKEEP_PENDING", JSON.stringify(pendingFields(error)));
        await this.alarms.schedule("home", Date.now() + membershipRefreshMs);
      })
      .finally(() => {
        if (this.homeUpkeepTask === work) this.homeUpkeepTask = undefined;
      });
    this.homeUpkeepTask = work;
    this.ctx.waitUntil(work.catch(() => console.error("POOL_HOME_UPKEEP_REARM_PENDING")));
  }
  private async homeUpkeep(trace: PoolUpkeepTrace<"home">) {
    await this.changes.deliver().catch(() => console.error("POOL_CHANGES_PENDING"));
    await trace
      .run("candidate_probe", () => this.candidateProbe.tick())
      .catch(() => console.error("POOL_CANDIDATE_PROBE_KEY_CLEANUP_PENDING"));
    await trace
      .run("primary_retirement", () => this.handoff.retireDrained())
      .catch(() => console.error("POOL_PRIMARY_RETIREMENT_PENDING"));
    await trace
      .run("app_models", () => this.appModels.tick())
      .catch(() => console.error("POOL_APP_MODEL_KEY_CLEANUP_PENDING"));
    // Its own pass: the read queues behind a saturated Home, so it runs beside this one and can end
    // after this pass's line.
    const report = new PoolUpkeepTrace("home");
    this.ctx.waitUntil(
      this.homeDatabasePool.report(
        (homeDatabasePool) => report.observe({ homeDatabasePool }),
        (read) => report.pass("home_database_pool", read),
      ),
    );
    await trace.run("memberships", () => this.memberships.tick());
    await trace.run("computers", () => this.computers.expire());
    await trace.run("warm", () =>
      this.handoff.warm(() => this.lifecycle.then((lifecycle) => lifecycle.warm())),
    );
    // After warmth, so routing can never delay it.
    // RouteAssignments logs its own failure streak, once when it starts and once when it ends.
    await trace
      .run("routes", () => this.routes.tick(AbortSignal.timeout(60_000)))
      .catch(() => undefined);
    await trace.run("first_request", () =>
      reportWhenDue(this.ctx.storage, "first-request", (progress) =>
        this.computers.observeUsage(undefined, true, progress),
      ),
    );
    await trace.run("control", () => this.control.expire());
    this.ctx.waitUntil(
      this.allowances
        .refresh()
        .catch(() => console.error("POOL_PLAN_ALLOWANCE_REFRESH_PENDING"))
        .then(() =>
          this.allowances.reportExpiring((rows) => captureAllowanceExpiry(this.env, rows)),
        )
        .catch(() => console.error("POOL_PLAN_ALLOWANCE_EXPIRY_ALERT_FAILED")),
    );
    await trace.run("prices", () => this.prices.run());
    await trace.run("overview_prices", () => this.overviewPrices.refresh());
    // Usage is a report: a slow or failing read must not hold the pool's own upkeep.
    await trace
      .run("usage", () =>
        reportWhenDue(this.ctx.storage, "usage", (progress) => this.usage.observe(progress)),
      )
      .catch((error: unknown) => console.error("Pool usage observation failed", error));
    await trace
      .run("accounts", () =>
        reportWhenDue(this.ctx.storage, "account-observations", () =>
          publishAccountObservations(this.env.TOOLS_SERVICE, this.env.POOL_APP_SIGNING_KEY),
        ),
      )
      .catch(() => console.error("POOL_ACCOUNT_OBSERVATIONS_PENDING"));
    if (this.env.POOL_MODEL_HISTORY_ENABLED === "true") this.startModelHistory();
  }

  /**
   * The model-history pass as its own task: the Home pass's steps never wait for it, one pass runs
   * at a time, and a code handover waits for it as for the Home pass.
   */
  private startModelHistory() {
    // Its own pass: it outlives the Home pass that starts it, so it writes its own line.
    const trace = new PoolUpkeepTrace("home");
    if (this.modelHistoryTask) {
      // A pass still running is joined, never started twice; this line says so.
      this.ctx.waitUntil(trace.pass("model_history_shared", async () => {}));
      return;
    }
    // Opened only once the pass is due, as home_database_pool's: a Home pass with nothing to run
    // writes no history line.
    const work = reportWhenDue(this.ctx.storage, "model-history", (progress) =>
      trace.pass("model_history", () => runModelHistoryPass(this.modelHistoryPass(), progress)),
    )
      // The reliability line's closed words: a failure kind and, for a database error, its SQLSTATE.
      .catch((error: unknown) =>
        console.error("POOL_MODEL_HISTORY_FAILURE count=1", reliabilityFailure(error)),
      )
      .finally(() => {
        if (this.modelHistoryTask === work) this.modelHistoryTask = undefined;
      });
    this.modelHistoryTask = work;
    this.ctx.waitUntil(work);
  }

  /**
   * The model-history pass's steps, each in sessions of its own. The rollup and capture-hours ticks
   * end after the hour in flight once a code handover starts, so the handover waits for one hour's
   * work, never the whole tick.
   */
  private modelHistoryPass(): ModelHistoryPass {
    const connection = this.env.POOL_AUTH_DATABASE?.connectionString;
    const session = <T>(work: (db: HistoryDatabase) => Promise<T>) =>
      withHistoryDatabase(connection, work, { totalTimeoutMs: 20_000 });
    const target = this.env.POOL_AVAILABILITY_TARGET;
    const stopped = () => this.handover.draining;
    return {
      // Its timeouts keep their own reason, so the failure line can name it.
      session: (work) => withHistoryDatabase(connection, work, { timeoutFailure: "history" }),
      publish: (changes) =>
        publishPoolChanges(this.env.TOOLS_SERVICE, this.env.POOL_APP_SIGNING_KEY, changes),
      ...(validProbeTarget(target)
        ? {
            reliability: () =>
              recordReliability(this.ctx.storage, target, (now) =>
                readReliabilityInSession(connection, target, now),
              ),
          }
        : {}),
      rollup: () => usageRollupTick(this.ctx.storage, session, { stopped }),
      hours: () => captureHoursTick(this.ctx.storage, session, { stopped }),
      gap: () => session(logHistoryGap),
      stopped,
    };
  }

  /** PoolRoutePeer's owner check: only routes this pool assigned to a credential it holds. */
  routeOwner(input: { routeId: string }) {
    // Never queued behind a pass: a queued Home write's own tunnel may be waiting on this answer.
    return this.routes.routeOwner(input.routeId);
  }
  async migrationInventory(): Promise<void> {
    await reportPoolStorage(this.ctx.storage);
  }

  /** `caller`: the deployed entrypoint's own code, passed only by its signed adoption read. */
  deploymentIdentity(caller?: unknown) {
    const code = caller === undefined ? undefined : decodeControllerCode(caller);
    if (code) this.handover.offer(code);
    return {
      candidate: productionOpsRelease,
      workerInput: poolWorkerRevision,
      imageHash: this.env.POOL_IMAGE_HASH,
      instanceId: this.ctx.id.toString(),
    };
  }
  async imageReleaseReady() {
    try {
      const selected = await this.handoff.selected();
      return (
        !!this.env.POOL_DESIRED_IMAGE_INPUT &&
        (selected?.imageInput ?? this.env.POOL_IMAGE_HASH) === this.env.POOL_DESIRED_IMAGE_INPUT
      );
    } catch {
      return false;
    }
  }

  async deploymentReady() {
    this.ensureAlarm();
    return {
      ...this.deploymentIdentity(),
      ...(await this.handoff.deploymentReady(() =>
        this.lifecycle.then((lifecycle) => lifecycle.deploymentReady()),
      )),
    };
  }

  async migrateCodexWebSockets(approved?: Pick<CodexWebSocketPlan, "digest" | "pending">) {
    return migrateCodexWebSockets(this.mirrorHome, approved);
  }

  async runtimeHandoff(request: Request) {
    this.ensureAlarm();
    this.handoffsInFlight++;
    try {
      return await handleRuntimeHandoff(
        request,
        this.handoff,
        {
          candidate: productionOpsRelease,
          workerInput: poolWorkerRevision,
        },
        this.env.POOL_DEPLOYMENT_KEY ?? "",
        this.fleet,
        this.candidateProbe,
        this.bookmarks,
        () => this.allowances.alertDelivery(),
        () => this.usageRollupAutoState().then(usageRollupInspect),
        () => this.captureHoursAutoState().then(captureHoursInspect),
      );
    } finally {
      this.handoffsInFlight--;
    }
  }

  /** The rest of an answer an earlier instance of this object was streaming when it ended (#1642). */
  resume(input: unknown): Promise<Response> {
    return governedResume(input, {
      draining: () => this.handover.draining,
      cut: (requestId) => this.modelStreams.wasCut(requestId) || this.computers.wasCut(requestId),
      // A resume never starts or recovers a container: no admission recovery here.
      admit: (call, requestId) => admitModelCall(call, this.admission(undefined, false), requestId),
      track: (request, work) => this.handoverCount.track(request, work),
      serve: async (parsed, request) => {
        if (parsed.target.kind === "runtime")
          return this.fleet.resume(parsed.target.identity, request);
        const container = this.ctx.container;
        return this.handoff.forward(request, 8317, undefined, async (forwarded, prepared) => {
          // A stopped container's answers went with it; never start one to look.
          if (!container?.running) return resumeGone();
          // Its own readiness read, never a warm-up: a resume neither starts, stops nor waits
          // out a restart.
          const status = await readRuntimeHealth(
            container.getTcpPort(8318),
            this.env.POOL_MANAGEMENT_KEY,
            AbortSignal.timeout(readinessReadMs),
          ).catch(() => undefined);
          const routed = resumeRoute(forwarded, 8317, status);
          if (routed === "gone") return resumeGone();
          prepared();
          return toLayer(
            routed.request,
            async (request, port) =>
              routeSafeAnswer(
                request,
                port,
                containerAnswer(await container.getTcpPort(port).fetch(request)),
              ),
            () => container.running,
          );
        });
      },
      fallback: (requestId, signal) =>
        this.modelStreams.acquire(crypto.randomUUID(), "", signal, requestId),
      finish: (requestId) =>
        resumedTerminal(this.env, requestId, (work) => this.ctx.waitUntil(work)),
    });
  }

  /**
   * `take()` clears a due deadline before its pass runs, and only the pass re-arms it, so a reset
   * that cuts the pass leaves its owner none; the alarm the other owner keeps set hides that from
   * `ensure()`. A missing deadline comes back from each owner's own durable condition: the fleet's
   * rows and selection, so an empty fleet stays asleep, and Home's live memberships while a runtime
   * is selected, so a Home with nothing to renew stays asleep too.
   */
  private async restoreDeadlines() {
    const { homeDeadline, fleetDeadline } = await this.alarms.inspect();
    if (fleetDeadline === null) await this.fleet.reschedule();
    // With nothing selected, Home stays unarmed, as in `ensure()`: a pass inside the call that built
    // the object would move the change revisions a view reads around its query. A cut pass already
    // lost one renewal against a 12 s lease, so a live pool's Home is due at once.
    if (
      homeDeadline === null &&
      !this.homeUpkeepTask &&
      (await this.ctx.storage.get(slotSelectionKey)) !== undefined &&
      (await this.memberships.live())
    )
      await this.alarms.schedule("home", Date.now());
    await this.alarms.rearm();
  }

  /** Arms the upkeep alarm if nothing has, without holding the caller. */
  private ensureAlarm() {
    // A running alarm handler or Home pass re-arms its own deadline when it ends; the platform
    // reads the alarm as unset meanwhile, and arming then would only pull both owners to now.
    if (this.alarmInFlight || this.homeUpkeepTask) return;
    // The raw key, so a selection that no longer decodes still arms the recovery that reports it.
    const work = this.alarms.ensure(
      async () => (await this.ctx.storage.get(slotSelectionKey)) !== undefined,
    );
    if (work)
      this.ctx.waitUntil(
        work
          .then(() => this.restoreDeadlines())
          .catch(() => console.error("POOL_ALARM_ENSURE_PENDING")),
      );
  }

  async fetch(request: Request): Promise<Response> {
    // Before the first await: what follows is this object's own work, not time spent queued for it.
    const arrival = poolArrival(request);
    request = followsCaller(arrival.request);
    this.ensureAlarm();
    const pathname = new URL(request.url).pathname;
    if (pathname === poolChangesPath)
      return readCommittedPoolChanges(request, {
        signingKey: this.env.POOL_APP_SIGNING_KEY,
        previousSigningKey: this.env.POOL_APP_SIGNING_KEY_PREVIOUS,
        current: async (pool) => {
          const snapshot = await withHistoryDatabase(
            this.env.POOL_AUTH_DATABASE?.connectionString,
            (db) => readPoolHistorySnapshot(db, pool),
          );
          return {
            revisions: [...(await this.changes.current(pool)), ...snapshot.revisions],
            ...(snapshot.deadline ? { validUntil: Date.parse(snapshot.deadline) } : {}),
          };
        },
      });
    if (pathname.startsWith(`${homePeerPath}/`))
      return handleHomePeerUpgrade(request, {
        route: (source, ordinal) => this.fleet.homePeer(source, ordinal),
        open: (source) => {
          if (source.kind !== "legacy") throw new Error("Legacy peer source required");
          return this.peers.open(source);
        },
      });
    try {
      await requireActivePoolOrganization(request, {
        signingKey: this.env.POOL_APP_SIGNING_KEY,
        previousSigningKey: this.env.POOL_APP_SIGNING_KEY_PREVIOUS,
        tools: this.env.TOOLS_SERVICE,
      });
    } catch (error) {
      return failureResponse(error);
    }
    if (pathname === runtimeRecoveryPath && (await this.handoff.selected()))
      return Response.json(
        { error: "Selected runtime recovery requires the release handoff" },
        { status: 409 },
      );
    if (pathname === runtimeRecoveryPath)
      return handleRuntimeRecovery(
        request,
        {
          inspectRuntimeRecovery: (id) => this.recovery.inspect(id),
          recoverRuntime: (approval) => this.recovery.run(approval),
        },
        this.env.POOL_APP_SIGNING_KEY,
      );
    if (pathname === importRemovalPath)
      return handleImportRemoval(
        request,
        this.importRemoval,
        this.env.POOL_APP_SIGNING_KEY,
        `https://${brand.host}`,
      );
    if (pathname === removalIntentPath)
      return handleRemovalIntent(request, {
        signingKey: this.env.POOL_APP_SIGNING_KEY,
        previousSigningKey: this.env.POOL_APP_SIGNING_KEY_PREVIOUS,
        refresh: (pool) => this.memberships.refresh(pool),
        selected: async (pool) => {
          const policy = await this.memberships.authority(pool);
          if (!policy) return unavailable();
          return policy.accounts;
        },
        record: (pool, references, actor, operation, issuedAt) =>
          this.control.recordRemovalIntent(pool, references, actor, operation, issuedAt),
      });
    if (pathname === accountAcquisitionPath) return this.control.acquire(request);
    if (pathname === membershipPath) {
      try {
        const recovery = await this.memberships.reserve(request);
        this.ctx.waitUntil(
          recovery
            ? this.memberships.ensure(recovery.pool, recovery.organization).catch(() => {})
            : this.memberships.tick(),
        );
        return new Response(null, { status: 204 });
      } catch {
        return Response.json({ error: "membership_unavailable" }, { status: 503 });
      }
    }
    // Refused and counted here, before the call records its single-use nonce or mints a key.
    if (pathname === appModelPath)
      return this.handover.draining
        ? handoverRefusal(request)
        : this.handoverCount.track(request, () => this.appModels.handle(request));
    if (pathname === accountMirrorPath)
      return handleAccountKeyMirror(request, {
        home: this.mirrorHome,
        routes: this.routes,
        signingKey: this.env.POOL_APP_SIGNING_KEY,
        previousSigningKey: this.env.POOL_APP_SIGNING_KEY_PREVIOUS,
      });
    if (pathname === accessPath) return this.computers.access(request);
    if (pathname === nativeControlPath) return this.computers.nativeControl(request);
    // Before the /pool/v1 bearer check: a device's model assertion is this read's only credential.
    if (pathname === nativeUsagePath) return this.computers.nativeUsage(request);
    if (pathname === nativeSessionPath) {
      try {
        return nativeSession(await this.computers.nativeSession(request));
      } catch (error) {
        return failureResponse(error);
      }
    }
    if (pathname === usageAccountLabelPath)
      return handleUsageAccountLabel(request, {
        signingKey: this.env.POOL_APP_SIGNING_KEY,
        previousSigningKey: this.env.POOL_APP_SIGNING_KEY_PREVIOUS,
        set: (pool, input) => this.usageAccountLabels.set(pool, input),
      });
    let poolClaims: Awaited<ReturnType<typeof requirePoolUse>>;
    if (isControlPath(pathname)) {
      try {
        poolClaims = await requirePoolUse(request, {
          signingKey: this.env.POOL_APP_SIGNING_KEY,
          previousSigningKey: this.env.POOL_APP_SIGNING_KEY_PREVIOUS,
          permissions: (pool, user) => this.computers.permissions(pool, user),
        });
      } catch (error) {
        return failureResponse(error);
      }
    }
    if (creditRoutingPaths.has(pathname))
      return handleCreditRouting(request, {
        home: this.mirrorHome,
        signingKey: this.env.POOL_APP_SIGNING_KEY,
        previousSigningKey: this.env.POOL_APP_SIGNING_KEY_PREVIOUS,
        ensure: (pool, organization) => this.memberships.ensure(pool, organization),
        refused: () => this.routes.refusedReferences(),
      });
    if (
      pathname === poolUsageSeriesPath ||
      pathname === poolUsageSummaryPath ||
      pathname === lastSuccessAtPath ||
      pathname === poolOverviewPath ||
      pathname === poolPersonalOverviewPath
    )
      return handleUsageSeries(request, {
        home: this.mirrorHome,
        signingKey: this.env.POOL_APP_SIGNING_KEY,
        previousSigningKey: this.env.POOL_APP_SIGNING_KEY_PREVIOUS,
        connectionString: this.env.POOL_AUTH_DATABASE?.connectionString,
        accountLabels: (pool) => this.usageAccountLabels.read(pool),
        currentPrices: (targets) => this.overviewPrices.readTable(targets),
        failed: () =>
          this.ctx.waitUntil(captureError(this.env, "pool_usage_read_failed", pathname)),
      });
    if (
      pathname === managedUsagePath ||
      pathname === managedCapPath ||
      pathname.startsWith("/__setup/v1/")
    )
      return this.computers.handle(request);
    if (pathname === "/pool/v1/computers" || pathname === "/pool/v1/setup-context") {
      const response = await this.computers.context(request);
      // Connect reads this when it opens; copying a setup prompt next mints a key in Home, so start
      // a cold pool now rather than on that click. Only an authorized read may start the shared
      // container. A failed warm is retried by the next Home call.
      if (response.ok) this.ctx.waitUntil(this.managementReady().catch(() => {}));
      return response;
    }
    if (pathname === summaryPath || pathname === "/pool/v1/usage/capacity")
      return this.usage.handle(request);
    if (pathname === ownerModelImportPath)
      return handleOwnerUsageImport(request, {
        signingKey: this.env.POOL_APP_SIGNING_KEY,
        previousSigningKey: this.env.POOL_APP_SIGNING_KEY_PREVIOUS,
        connectionString: this.env.POOL_AUTH_DATABASE?.connectionString,
        importAccounts: (pool) => importAccountTargets(this.mirrorHome, pool),
      });
    if (pathname === modelHistoryPath || pathname === modelImportPath)
      return (pathname === modelHistoryPath ? handleModelHistory : handleUsageImport)(request, {
        signingKey: this.env.POOL_APP_SIGNING_KEY,
        previousSigningKey: this.env.POOL_APP_SIGNING_KEY_PREVIOUS,
        connectionString: this.env.POOL_AUTH_DATABASE?.connectionString,
        permissions: (pool, caller) => this.computers.permissions(pool, caller),
        currentPrices: (targets) => this.overviewPrices.readTable(targets),
        importAccounts: (pool) => importAccountTargets(this.mirrorHome, pool),
      });
    if (pathname === selfModelImportPath)
      return handleSelfUsageImport(request, {
        signingKey: this.env.POOL_APP_SIGNING_KEY,
        previousSigningKey: this.env.POOL_APP_SIGNING_KEY_PREVIOUS,
        connectionString: this.env.POOL_AUTH_DATABASE?.connectionString,
        permissions: (pool, caller) => this.computers.permissions(pool, caller),
      });
    if (isControlPath(pathname)) {
      try {
        // History, capacity and setup reads above do not depend on Home membership or readiness.
        if (poolClaims && !isPoolAcquisitionPath(request.method, pathname))
          await this.memberships.ensure(poolClaims.pool, poolClaims.organization);
      } catch (error) {
        return failureResponse(error);
      }
      return this.control.handle(request);
    }
    const port = poolPort(pathname);
    if (!port && pathname !== "/__warm") return new Response(null, { status: 404 });
    return this.forward(request, undefined, arrival);
  }

  private forward(
    request: Request,
    appModel?: ModelIdentity,
    arrival?: PoolArrival,
  ): Promise<Response> {
    const port = poolPort(new URL(request.url).pathname);
    // An app model call was already refused or counted where it entered the object.
    if (port !== 8317 || appModel !== undefined)
      return this.forwardPool(request, port, appModel, arrival);
    // Refused or counted in the same synchronous step, so no call slips past the handover's count.
    if (this.handover.draining) return Promise.resolve(handoverRefusal(request));
    return this.handoverCount.track(request, () =>
      this.forwardPool(request, port, undefined, arrival),
    );
  }

  /** What a first call and a resume of one are both admitted by (`admitModelCall`). */
  private admission(appModel?: ModelIdentity, recover = true) {
    return {
      ...(appModel === undefined ? {} : { appModel }),
      env: this.env,
      computers: this.computers,
      memberships: this.memberships,
      ...(recover
        ? { recoverAdmission: (signal: AbortSignal) => this.fleet.recoverAdmission(signal) }
        : {}),
      streams: this.modelStreams,
    };
  }

  private forwardPool(
    request: Request,
    port: ReturnType<typeof poolPort>,
    appModel?: ModelIdentity,
    arrival?: PoolArrival,
  ): Promise<Response> {
    return forwardPoolRequest(request, port, {
      ...this.admission(appModel),
      ...(arrival === undefined ? {} : { arrival }),
      lifecycle: this.lifecycle,
      protection: this.protection,
      databasePool: this.homeDatabasePool,
      route: (request, target, pool, legacy, beforeDispatch, identity) => {
        if (request.headers.has(candidateProbeHeader))
          return this.candidateProbe.route(request, identity, beforeDispatch);
        const primary = (attempt: Request = request, dispatch = beforeDispatch) =>
          this.handoff.forward(attempt, target, pool, legacy, dispatch);
        return target === 8317
          ? this.fleet.forward(request, pool, primary, beforeDispatch)
          : primary();
      },
      warm: (legacy) => this.handoff.warm(legacy),
      fetch: async (forwarded, target) => {
        if (!this.ctx.container) throw new Error("Pool container unavailable");
        const answer = containerAnswer(
          await this.ctx.container.getTcpPort(target).fetch(forwarded),
        );
        return routeSafeAnswer(forwarded, target, answer);
      },
      running: () => this.ctx.container?.running === true,
      defer: (work) => this.ctx.waitUntil(work),
    });
  }
}

function singleton(env: PoolEnvironment) {
  // Jurisdiction constrains the DO itself. Container placement is configured separately.
  return env.PoolContainer.jurisdiction("eu").getByName("control-plane");
}

/**
 * Every call to the pool's Durable Object carries the Worker's receive times. A call that fails
 * before the object answers is the one request the object can never report itself.
 */
async function callController(
  request: Request,
  env: PoolEnvironment,
  receivedAt: number,
  defer: (work: Promise<unknown>) => void,
  readmit: (call: Request) => Promise<boolean>,
): Promise<Response> {
  // Every call to the object, first and replayed; each carries its own call time, so a replay's
  // queue wait is not the failed attempt's.
  const calls: number[] = [];
  let failure: unknown;
  let answered = false;
  const requestId = crypto.randomUUID();
  const unanswered = (error: unknown, response?: Response) => {
    try {
      const pathname = new URL(request.url).pathname;
      // Cloudflare marks an error the object's own code threw, and one from an object with more
      // work queued than it can take. Only the first means the handler ran.
      // What the object last failed with, not an abort that ended the wait for a replay.
      const cut = failure ?? error;
      const flag = (name: string) =>
        typeof cut === "object" && cut !== null && Reflect.get(cut, name) === true;
      const event = startPoolRequestEvent(env, () => ({
        // The same ID as the hop's log lines and any answer the Worker gave.
        requestId,
        method: request.method,
        route: endpointMetadata(pathname).endpoint ?? pageTemplate(pathname),
        port: poolPort(pathname),
        receivedAt,
        calledAt: calls.at(-1) ?? receivedAt,
        firstCalledAt: calls.length > 1 ? calls[0] : undefined,
        traceparent: request.headers.get("traceparent"),
        defer,
      }));
      const outcome = request.signal.aborted
        ? "client_closed"
        : controllerInstanceEnded(cut)
          ? "controller_reset"
          : flag("remote")
            ? "controller_failed"
            : "controller_unavailable";
      event?.set({
        // An object that never ran the call placed it nowhere; one that ran it and then failed or
        // ended may have sent it to a runtime, and its own event went with it.
        ...(outcome === "controller_unavailable" ? unplaced : unknownPlacement),
        cause:
          error instanceof DOMException ? error.name : error instanceof Error ? "Error" : "unknown",
        overloaded: flag("overloaded"),
      });
      event?.end({ outcome, status: response?.status });
    } catch {
      console.error("POOL_REQUEST_EVENT_UNAVAILABLE");
    }
  };
  let response: Response;
  try {
    // The controller hop owns retries and its own log lines.
    response = await fetchController(request, {
      controller: () => {
        const stub = singleton(env);
        return {
          fetch: async (forwarded: Request) => {
            const at = Date.now();
            calls.push(at);
            try {
              const answer = await stub.fetch(
                stampPoolReceive(
                  forwarded,
                  receivedAt,
                  at,
                  calls.length > 1 ? calls[0] : undefined,
                ),
              );
              answered = true;
              return answer;
            } catch (error) {
              failure = error;
              throw error;
            }
          },
          // A resume comes after the answer started, so it is no call this event times.
          resume: (input: StreamResumeInput) => stub.resume(input),
        };
      },
      env,
      defer,
      requestId,
      signing: { key: env.POOL_APP_SIGNING_KEY, previous: env.POOL_APP_SIGNING_KEY_PREVIOUS },
      readmit,
    });
  } catch (error) {
    unanswered(error);
    throw error;
  }
  // Retry advice or an unknown outcome the hop built itself after a reset: the object never
  // answered, so it never reported this request.
  if (!answered) unanswered(failure, response);
  return response;
}

export async function handlePoolWorkerRequest(
  request: Request,
  env: PoolEnvironment,
  lookupHomeApiKey: HomeApiKeyLookup = hasActiveHomeApiKey,
  defer: (work: Promise<unknown>) => void = (work) => void work.catch(() => {}),
): Promise<Response> {
  const receivedAt = Date.now();
  const readmit = async (call: Request) => !(await homeKeyRefusal(call, env, lookupHomeApiKey));
  const controller = (forwarded: Request) =>
    callController(forwarded, env, receivedAt, defer, readmit);
  request = followsCaller(stripModelLifetimeRequest(request));
  const pathname = new URL(request.url).pathname;
  // The production-ops lane's signed certificate operation; it needs only the history database.
  if (pathname === importCompletionOpsPath)
    return handleImportCompletionOps(
      request,
      env.POOL_AUTH_DATABASE?.connectionString,
      env.POOL_APP_SIGNING_KEY,
      `https://${brand.host}`,
    );
  if (pathname === bulkImportPath)
    return routeBulkImport(request, {
      signingKey: env.POOL_APP_SIGNING_KEY,
      previousSigningKey: env.POOL_APP_SIGNING_KEY_PREVIOUS,
      jobs: env.BulkUsageImport,
    });
  // The router resumes a stream whose entry went down; it names the call it carried (router-resume.ts).
  if (pathname === routerResumePath)
    return routerResume(
      request,
      { key: env.POOL_APP_SIGNING_KEY, previous: env.POOL_APP_SIGNING_KEY_PREVIOUS },
      async (input, call) => {
        if (!(await readmit(call))) {
          boundedLog("POOL_ROUTER_RESUME_REFUSED", {
            requestId: input.requestId,
            reason: "credentials",
          });
          return resumeGone();
        }
        const resumed: Response = await singleton(env).resume(input);
        return resumed;
      },
    );
  if (pathname === routeAcquisitionPath) return routeAcquisition(request, env);
  // Answered here, without waking the container.
  if (pathname === poolReleasePath)
    return poolRelease(request, env, undefined, () => singleton(env).imageReleaseReady());
  if (
    pathname === removalIntentPath ||
    pathname === importRemovalPath ||
    pathname === appModelPath ||
    pathname === accountMirrorPath ||
    pathname === nativeControlPath ||
    pathname === nativeSessionPath
  )
    return controller(request);
  if (
    pathname !== accountAcquisitionPath &&
    pathname !== accessPath &&
    pathname !== membershipPath &&
    !isControlPath(pathname) &&
    !isPublicModelPath(pathname) &&
    !pathname.startsWith("/__setup/v1/")
  ) {
    return new Response(null, { status: 404 });
  }
  if (isPublicModelPath(pathname)) {
    const refused = await homeKeyRefusal(request, env, lookupHomeApiKey);
    if (refused) return refused;
  }
  return controller(request);
}

/**
 * The entry's check of a direct model call's Home API key, for a first call and for a resume of
 * one alike. A device call carries its own assertion, which the controller checks.
 */
async function homeKeyRefusal(
  request: Request,
  env: PoolEnvironment,
  lookupHomeApiKey: HomeApiKeyLookup,
): Promise<Response | undefined> {
  if (request.headers.has(nativeModelHeader)) return undefined;
  const { supplied, values } = homeApiKeyCandidates(request);
  if (!supplied) return modelAuthResponse(401, "Missing API key");
  if (values.length === 0) return modelAuthResponse(401, "Invalid API key");
  try {
    const connectionString = env.POOL_AUTH_DATABASE?.connectionString;
    if (!connectionString) return modelAuthResponse(503, "Authentication service unavailable");
    if (!(await lookupHomeApiKey(connectionString, values)))
      return modelAuthResponse(401, "Invalid API key");
  } catch {
    return modelAuthResponse(503, "Authentication service unavailable");
  }
  return undefined;
}

function modelAuthResponse(status: 401 | 503, error: string): Response {
  return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}

/** Only a service binding that explicitly selects this named entrypoint can invoke it. */
export class PoolOperations extends WorkerEntrypoint<PoolEnvironment> {
  async fetch(request: Request): Promise<Response> {
    request = detachFromCaller(request);
    const path = new URL(request.url).pathname;
    if (path === "/automatic-recovery-observation") {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      const pool = new URL(request.url).searchParams.get("pool") ?? undefined;
      if (!validProbeTarget(pool)) return new Response(null, { status: 400 });
      try {
        return Response.json(await singleton(this.env).automaticRecoveryObservation(pool), {
          headers: { "Cache-Control": "no-store" },
        });
      } catch (error) {
        if (error instanceof RecoveryRefused)
          return Response.json(
            { error: "runtime_recovery_refused" },
            { status: error.status, headers: { "Cache-Control": "no-store" } },
          );
        throw error;
      }
    }
    if (path === "/availability") {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      const pool = new URL(request.url).searchParams.get("pool") ?? undefined;
      if (!validProbeTarget(pool)) return new Response(null, { status: 400 });
      return Response.json(await singleton(this.env).availabilityProbe(pool), {
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (path === runtimeHandoffPath)
      return throughController(runtimeHandoffPath, () =>
        singleton(this.env).runtimeHandoff(request),
      );
    if (path === deploymentReadinessPath)
      return handleDeploymentReadiness(
        request,
        {
          candidate: productionOpsRelease,
          workerInput: poolWorkerRevision,
          imageHash: this.env.POOL_IMAGE_HASH,
        },
        this.env.POOL_DEPLOYMENT_KEY ?? "",
        (phase) =>
          // The envelope named exactly this code, so only a signed adoption read starts a handover.
          phase === "adoption"
            ? singleton(this.env).deploymentIdentity({
                candidate: productionOpsRelease,
                workerInput: poolWorkerRevision,
              })
            : singleton(this.env).deploymentReady(),
      );
    if (path === runtimeRecoveryPath) return singleton(this.env).fetch(request);
    if (
      [
        historySchemaCatalogPath,
        historyJournalActivationPath,
        historyBackfillPath,
        historyTrafficPath,
        historyImportCompletionPath,
        historyUsageRollupPath,
      ].includes(path)
    )
      return handleModelHistoryOperation(
        request,
        this.env.POOL_AUTH_DATABASE?.connectionString,
        () => singleton(this.env).usageRollupAutoState(),
      );
    if (path !== "/codex-websockets") return new Response(null, { status: 404 });
    try {
      let approved: Pick<CodexWebSocketPlan, "digest" | "pending"> | undefined;
      if (request.method === "POST") {
        const value: unknown = await request.json();
        if (
          !value ||
          typeof value !== "object" ||
          !("digest" in value) ||
          !("pending" in value) ||
          typeof value.digest !== "string" ||
          !/^[a-f0-9]{64}$/.test(value.digest) ||
          typeof value.pending !== "number" ||
          !Number.isSafeInteger(value.pending) ||
          value.pending < 0
        )
          return new Response(null, { status: 400 });
        approved = { digest: value.digest, pending: value.pending };
      } else if (request.method !== "GET") return new Response(null, { status: 405 });
      return Response.json(await singleton(this.env).migrateCodexWebSockets(approved), {
        headers: { "Cache-Control": "no-store" },
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  }
}

export default {
  fetch(request: Request, env: PoolEnvironment, ctx: ExecutionContext) {
    return handlePoolWorkerRequest(request, env, undefined, (work) => ctx.waitUntil(work));
  },
  async scheduled(event: ScheduledEvent, env: PoolEnvironment) {
    if (event.cron === availabilityCron) {
      await runAvailabilityProbe(
        env,
        (pool) => singleton(env).availabilityProbe(pool, true),
        (pool) => singleton(env).reliabilitySlo(pool),
        productionOpsRelease,
        {
          read: () => singleton(env).availabilityEpisode(),
          write: (episode) => singleton(env).recordAvailabilityEpisode(episode),
        },
        () => singleton(env).usageRollupAutoState().then(usageRollupStuckPools),
        () => singleton(env).captureHoursAutoState().then(captureHoursStuckPools),
      );
      return;
    }
    if (event.cron === inventoryCron) {
      await reportPoolInventory(env.POOL_AUTH_DATABASE);
      await singleton(env).migrationInventory();
      return;
    }
    const response = await singleton(env).fetch("http://pool/__warm");
    if (!response.ok) throw new Error("Pool prewarming failed");
  },
};
