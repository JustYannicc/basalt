# CLIProxyAPI pool container

This image runs one Home control plane and one CLIProxyAPI node in one container. Deploy it as a Cloudflare Container with jurisdiction <code>eu</code>, regions <code>EEUR/WEUR</code>, and the default scheduling policy. The parent app owns that placement and keeps the container warm.

Cloudflare's faster <code>durable_object</code> scheduling and snapshot policy is unavailable with EU placement constraints. The [placement documentation](https://developers.cloudflare.com/containers/concepts/placement/) restricts those constraints to the default policy; the [scheduling-policy documentation](https://developers.cloudflare.com/containers/concepts/scheduling-policy/) describes the faster policy and its snapshots. Enforced EU placement takes priority. Warmth replaces fast wake: a five-minute alarm and scheduled trigger refresh the two-hour inactivity timeout, so ordinary quiet periods do not put the container to sleep. The Durable Object has a separate EU jurisdiction constraint. The routing Worker has no enforced location.

Deployments and crashes can still restart the container. A new process gets up to 180 seconds for startup. Once it has served traffic, a failed readiness check refuses the next model request immediately. Model refusals return <code>503</code> with <code>Retry-After: 2</code>, and the next alarm retries recovery. The timeout is a bound on one startup attempt, not a measured recovery time or availability guarantee. Live acceptance must record the first streamed response after at least one hour without client traffic, verify the boot identity stayed unchanged, and separately measure elapsed time from an observed deploy/crash restart until <code>/v1</code> answers again. Those production measurements remain pending deployment.

The upstream release pins live in `releases.json`; `sources.json` binds their source archives, privacy carries and the official Gemini CLI plugin to exact SHA-256 values. The runtime builds Home, the node and the plugins together with CGO on pinned Go Bookworm and runs on pinned Python slim Bookworm. Alpine cannot load this Go shared library because of its musl TLS limitation. The build checks both pinned SDKs and the unprivileged runtime user before producing the image. The privacy-upgrade regression builds its released no-plugin binaries with their historical supervisor from the pinned baseline context in CI.

## Build context

The Docker build context is this directory:

<pre><code>docker build -t basalt-pool:local containers/pool</code></pre>

## Runtime contract

Required environment:

- <code>POOL_DATABASE_URL</code>: PostgreSQL URI for Home's dedicated logical database. Direct connections and transaction pooling are supported. Query options are preserved, so pooled connections must omit unsupported startup options such as <code>options=-c%20role%3Dbasalt_pool_owner</code>.
- <code>POOL_MANAGEMENT_KEY</code>: Home management key. The supervisor maps it to Home's <code>MANAGEMENT_PASSWORD</code> environment override and uses it for local Management API calls and readiness authentication.

Optional environment:

- <code>POOL_DATABASE_SCHEMA_OWNER</code>: an existing role selected with <code>SET LOCAL ROLE</code> inside schema transactions. Signalbox supplies its provisioned stable owner. Standalone containers omit this to migrate as their database login. The login must have permission to select a configured owner; a missing or denied role emits <code>POOL_HOME_SCHEMA_OWNER_UNAVAILABLE</code> and ends startup without an internal retry.
- <code>POOL_APP_SIGNING_KEY</code>: the parent app supplies its existing pool signing key, 32 bytes encoded as lowercase hex, for native membership projections and request assertions. Native use fails closed without it. <code>POOL_APP_SIGNING_KEY_PREVIOUS</code> accepts the previous key during rotation.
- <code>POOL_MANAGEMENT_ALLOW_REMOTE</code>: defaults to <code>false</code>. The parent app sets <code>true</code> for Home management over the private controller path. The public router and pool Worker reject direct `/v0/management/*` and `/v8/management/*` requests. The Durable Object retains the internal mapping to port 8327; Home still requires the management key.

The supervisor verifies that /dev/shm is tmpfs before writing secrets. It keeps the PostgreSQL DSN, exchange config, Home JWT, and node certificate material in memory-backed storage. It imports the small exchange config only after Home exits with its explicit empty-database-config diagnostic, then deletes that file. Normal restarts use Home's database as the authority and PATCH only server port, routing, and remote-management fields. The patch does not include provider credentials, client API keys, or the stored management key.

Home runs its PostgreSQL migrations at startup. The database role must be able to create and migrate Home tables in the configured database/schema. The Home PostgreSQL URI accepts a direct provider URI; environment placeholders inside a YAML file are not expanded.

Home's Management API uses the <code>MANAGEMENT_PASSWORD</code> environment override, so no first-user or first-admin bootstrap is needed. The node enrollment endpoint issues a Home JWT; the node uses it to obtain its unique mTLS certificate. Temporary JWT and certificate files remain in /dev/shm. Each supervisor boot uses a separate memory-backed node home and enrolls a fresh node identity. This prevents an old cached certificate from being reused with a new enrollment JWT; old certificate records are not automatically revoked.

## Ports and readiness

- <code>8317</code>: CLIProxyAPI client API.
- <code>8327</code>: Home UI and Management API.
- <code>8318</code>: readiness endpoint.
- <code>127.0.0.1:20990</code>: outgoing routes, loopback only (see below).

<code>GET /ready</code> on port <code>8318</code> requires <code>Authorization: Bearer &lt;POOL_MANAGEMENT_KEY&gt;</code>. It returns HTTP <code>200</code> only while both processes are live, the CPA health endpoint is healthy, Home reports this node as healthy, and the native scheduler veto has an unexpired health lease, and HTTP <code>503</code> otherwise. A <code>503</code> body names one closed <code>refusal</code>: <code>policy_fused</code> after Home reported that the native-policy plugin fused, <code>policy_unproven</code> while the veto has no live lease, or <code>degraded</code> when the lease is live but Home or the node is unhealthy, in that order of precedence. While the native-policy plugin is configured but not active, Home refuses every account pick with <code>scheduler_unavailable</code> instead of falling back to its built-in selector. Apart from <code>refusal</code>, the <code>200</code> and <code>503</code> bodies are the same JSON object: <code>boot_id</code> and <code>started_at</code>, generated for each supervisor process; the database distance (<code>db_rtt_state</code>, and once measured <code>db_rtt_ms</code>); <code>location</code> when the platform names it; and <code>refresh_in_flight</code>, the number of credential refreshes Home has started and not yet written back, taken from Home's <code>/healthz</code> by the 2-second liveness check and left out once that reading is more than 3 seconds old or Home does not report it; and, once a minute has closed, <code>cpu_last_minute</code>: that minute's CPU in whole milliseconds for Home, the node, the resume layer, the supervisor and the rest of the cell's cgroup (<code>home_ms</code>, <code>node_ms</code>, <code>resume_ms</code>, <code>supervisor_ms</code>, <code>other_ms</code>), the cgroup's <code>cgroup_user_ms</code> and <code>cgroup_system_ms</code>, the host's <code>steal_ms</code> over <code>cpus</code> CPUs, the bytes and packets the cell's non-loopback interfaces received and sent (<code>net_rx_bytes</code>, <code>net_rx_packets</code>, <code>net_tx_bytes</code>, <code>net_tx_packets</code>), the window's <code>wall_ms</code>, and its counter <code>window</code>, so a reader logs each minute once. A window can run longer than a minute while the supervisor is busy (an in-place recovery), so divide by <code>wall_ms</code>; the counter starts again with each supervisor process, so a reader keys a window on <code>boot_id</code> and <code>window</code>. No secret, credential, user, node address, or database detail is included.

A runtime launched by the controller's selected path (it carries a launch generation and token) never replaces Home in place: the controller refuses a boot it did not start. Instead the supervisor ends the container, so the controller restarts it, when Home or the node exits, when Home reports the native-policy plugin fused, when the policy monitor thread has died, or when the output reader of Home or the node has died or has been stuck on one line for 10 seconds, including during the initial health wait. It prints one closed <code>POOL_SUPERVISOR_STOP</code> record with the reason (after <code>POOL_CHILD_EXIT</code> when a child exited) and keeps <code>/ready</code> (503) and <code>/diagnostics</code> answering while its children get their stop grace. A runtime started without a launch identity keeps the bounded in-place recovery.

On <code>SIGTERM</code> Home refuses new credential refreshes and waits up to 45 seconds for claimed ones to write back their new tokens, because the provider may already have rotated the old one; the supervisor gives Home 60 seconds before it kills it, so whatever stops the container must allow longer than that. A drain that gave up prints <code>POOL_HOME_REFRESH_DRAIN_TIMEOUT</code> with the count still in flight, and a child killed at the bound prints <code>POOL_CHILD_KILLED</code>: either can mean a rotated token was lost. When a provider rejects a refresh and Home disables the credential, the supervisor prints one closed <code>POOL_CREDENTIAL_REFRESH_REJECTED</code> record with the credential's opaque reference and the reason (<code>refresh_token_reused</code>, <code>refresh_token_revoked</code>, <code>refresh_token_expired</code>, <code>invalid_grant</code> or <code>unauthorized</code>).

A sign-in may name its own proxy: <code>GET /v8/management/oauth/auth-url?provider=&lt;p&gt;&amp;proxy_url=&lt;url&gt;</code> (http, https, socks5 or socks5h) sends that sign-in's code exchange and every call it makes only through the proxy, and the credential it creates keeps <code>proxy_url</code>, so its refreshes and quota calls use it too; the URL must name a host and a port. Without the field a sign-in behaves as before, and Home advertises the field as <code>oauth_session_proxy_v1</code> in <code>GET /v8/management/capabilities</code>. A proxy Home can't route through is refused before any session exists: HTTP <code>400</code> with <code>invalid_proxy_url</code>, or <code>proxy_unsupported</code> for plugin providers and for Claude with an http or https proxy, whose TLS client dials only through SOCKS. A proxy that can't be reached is never bypassed: a device sign-in's start answers HTTP <code>502</code> with <code>proxy_unavailable</code>, and any other sign-in ends with <code>proxy_unavailable</code> as its status error.

Supervisor output never waits on the container's stdout or stderr: lines go through a bounded queue per stream with its own writer, so a stalled stdout never holds back the stop and failure records on stderr; a full queue drops lines and later reports <code>POOL_OUTPUT_DROPPED</code> with the count, and the reader that drains Home's pipe never blocks. <code>GET /diagnostics</code> on port <code>8318</code>, with the same bearer as <code>/ready</code>, returns the boot id, each child's state and exit code, the stop reason, Home's projected crash tail and the last 256 supervisor lines with sequence numbers (<code>?after=&lt;seq&gt;</code> returns only newer ones). A stop destroys this state, so read it before one.

The supervisor probes Home's plugin registration and the loaded veto every 500 milliseconds, with one 250-millisecond budget for both calls. A successful sentinel-and-nonce veto renews a 1,500-millisecond monotonic lease. A missed probe keeps the previous lease until expiry; disabled or missing registration invalidates it immediately. The readiness handler checks expiry independently of the probe thread. Its authenticated response includes <code>X-Signalbox-Policy-Lease-Ms</code> with the remaining lease, while its JSON stays unchanged. The controller anchors that duration at request start and closes active model streams at expiry if renewal fails, including existing WebSocket connections. Home's fixed fuse diagnostic latches that plugin instance unhealthy; another successful probe of the same instance cannot clear the latch. Unloading and loading a new instance, or restarting Home, permits recovery.

The controller posts signed projections to authenticated <code>POST /native-policy</code> on port <code>8318</code>. The handler forwards them through the plugin's private Unix socket under <code>/dev/shm/cliproxy-pool</code>. Each pool has independent revisions. An older revision cannot undo a dirty acknowledgement. The scheduler reads only this in-memory projection during selection. Missing, dirty or expired authority refuses native selection; Home retains its normal key policy, limits and selection when every candidate is allowed.

The parent router owns <code>X-Signalbox-Pool-Boot</code>; it can read <code>boot_id</code> from /ready and attach that value to normal model responses for the warm-persistence proof.

The bounded unit tests use Python's standard library. From the repository root, run <code>python3 -m unittest containers.pool.test_bootstrap</code>. The parent owns the Docker/PostgreSQL integration run.

## Diagnostic privacy

The pool builds Home and its node from the exact release source commits. <code>sources.json</code> pins each source archive and privacy carry by SHA-256. The release patch registry binds that manifest. A version update must port the carries or meet their manual retirement proof before the image builds.

Both processes receive <code>CLIPROXY_DIAGNOSTICS_METADATA_ONLY=1</code>. The effective configuration enables commercial mode and disables request logging, debug output and file logging. The supervisor forwards validated privacy progress, retry and final audit counts, plus fixed startup and maintenance failure counts. Derived-column, cache-read and token-accounting backfill failures emit <code>POOL_HOME_MAINTENANCE_FAILURE</code> with one closed numeric category set.

When Home exits unexpectedly, <code>POOL_CHILD_EXIT</code> includes its last eight projected error records in <code>output_tail</code>. Child stderr and stdout share the same pipe. Capture runs before startup errors become category counts. Only Home's own formatter at error, fatal or panic level is accepted; timestamps, caller fields and request IDs are discarded. Home's formatter escapes embedded CR and LF after interpolating the message and fields, then appends exactly one physical line delimiter. Embedded formatter headers stay inside the same error slot and are never parsed again. Each record matches at most one fixed message template from pinned Home's <code>cmd/home/main.go</code>. Only that template's static text is emitted. The entire dynamic <code>%v</code> error slot, including punctuation, becomes one of 11 fixed labels, with the first matching class winning in this priority order: <code>fenced_or_retired</code>, <code>context_canceled</code>, <code>deadline_exceeded</code>, <code>conn_refused</code>, <code>eof</code>, <code>tls</code>, <code>dns</code>, <code>permission_denied</code>, <code>no_such_file</code>, <code>sql</code>, then <code>other</code>. The listen-address <code>%s</code> slot always becomes <code>redacted</code>. Unmatched records emit only the level and <code>unrecognized</code>. No input words or punctuation are copied from a dynamic slot, and the projection never decodes input or reads environment secrets. The coordinator accepts the classifier's bounded residual: at most about 4 bits per record, 8 records. A credential can influence the class label, so this is a deliberately bounded channel, not a claim of zero information disclosure. Every retained record is at most 512 bytes. Unformatted output and oversized physical lines are dropped. The framing change is a separate checksum-bound Home patch; the merged privacy carry and request pipeline stay unchanged. Normal output is not streamed and no file log is enabled. Dynamic details and text already suppressed inside Home are unavailable.

The stack enables container log observability with this image. Home's allowed count markers, quota collection metadata and supervisor phase records go to stdout; node output is suppressed. `POOL_QUOTA_COLLECTION` records one claimed collection with its account reference, provider and returned window field paths and durations, before quota parsing. Window keys with null or unusable quantities still appear; their presence does not mean a usable reading. Native UUID references match Home inventory; legacy IDs use a `sha256:` reference. The record includes probe success, JSON validity and truncation flags, with no quota values, bodies or tokens. The supervisor emits one <code>POOL_STARTUP_PHASE</code> JSON record when each measured phase exits, including when it raises. Its exact keys are <code>phase</code>, <code>start_ms</code>, <code>end_ms</code> and <code>duration_ms</code>. The phase is one of <code>home_boot</code>, <code>bootstrap_import</code>, <code>config_apply</code>, <code>node_launch</code> or <code>initial_health</code>. The integer fields are bounded to 24 hours and use monotonic milliseconds from supervisor <code>main()</code> entry; duration equals end minus start. No wall-clock time or boot identifier is included.

<code>home_boot</code> covers each Home process launch through the supervisor's readiness wait. An empty database config ends the first wait early; the supervisor then emits <code>bootstrap_import</code> and a second <code>home_boot</code>. The wait includes Home initialization before its readiness response. <code>config_apply</code> covers the fixed pool config patch. <code>node_launch</code> covers Home node-token creation and node process launch. <code>initial_health</code> waits for Home and node health. It includes node initialization and mTLS certificate enrollment after launch; those parts are not timed separately. Image pull happens before the supervisor starts and is not measured. Home migration, privacy-guard and historical-purge timings are not emitted as separate phases.

The Python supervisor and readiness server emit only <code>POOL_RUNTIME_FAILURE {"category":N,"count":1}</code> to stderr. They never print exception messages, exception class names, tracebacks or client addresses. The same projection handles uncaught main-thread, child-reader-thread and finalizer failures.

| Category | Failure location                                                  |
| -------- | ----------------------------------------------------------------- |
| 1        | Configuration and memory-backed storage setup                     |
| 2        | Home startup, initial import or configuration                     |
| 3        | Node enrollment or launch                                         |
| 4        | Initial Home and node health check                                |
| 5        | Running child process or health check                             |
| 6        | Uncaught main-thread failure, including cleanup                   |
| 7        | Uncaught thread failure                                           |
| 8        | Readiness HTTP handler                                            |
| 9        | An exception Python cannot propagate, such as a finalizer failure |

CI injects response and token sentinels into supervisor failures and a real readiness HTTP request, then checks both stdout and stderr. A subprocess exercises the actual entrypoint's thread, finalizer and cleanup failure hooks. The supervisor test also reaches readiness before injecting a running health-check failure. All three startup, runtime and HTTP regressions must fail against the previous image source without setup errors.

Usage diagnostics keep a client-key fingerprint for attribution. The fingerprint cannot authenticate a request. The credential store still keeps the live key that authentication needs. Provider response bodies, prompts, completions, authentication headers and raw client keys are excluded from usage diagnostics. Only closed billing tiers and validated numeric quota measurements survive alongside usage counters.

Application logs use the same privacy mode. The node emits a fixed <code>POOL_APP_LOG {"count":1}</code> line with a closed severity, timestamp and validated generated request ID before queuing a log. It never formats or forwards the original message or its attached fields. Home independently projects older nodes' payloads before console output and storage. Application-log addresses and arbitrary request IDs are removed. A PostgreSQL guard applies the same projection to inserts and updates from older writers.

Exact request verification keeps an opaque canonical UUID session ID. The node projects custom session text to a UUID before retaining it; Home refuses free-form session text. This preserves the importer's exact-account verification without retaining session content.

Home installs the PostgreSQL old-writer guard before listeners open. Historical audit and cleanup run after the listeners, in batches of at most 100 rows with five-second transaction limits. Each batch commits its audit counts, scrubbed rows and cursor together. Failed batches leave serving up, emit count-only retry signals and retry with backoff capped at one minute. Other historical backfills yield to this audit; live usage and billing continue. Restarts resume from the committed cursor. The final six-count audit is claimed once after cleanup, and its durable receipt remains in the database if the process dies before the line reaches logs. The existing cross-provider replay cache is unchanged.

The audit log reports <code>active_key_count</code> for distinct affected active credentials and <code>matched_active_key_copies</code> for diagnostic token copies matching those credentials. The same key can appear in both a usage column and its payload, so the copy count can exceed the key count. Distinct affected IDs remain in the private <code>home_data_migration_audit_key</code> journal. Unknown keys are represented there only by one-way fingerprints, so distinct counts stay correct across batch retries and restarts.

Historical application-log cleanup extends the same journal, including installations whose usage cleanup already completed. It pins an indexed upper bound and commits at most 100 projected rows with its cursor and count in each transaction. It preserves timestamps, closed severities and validated request IDs. The original usage audit remains unchanged. <code>POOL_APP_LOG_PRIVACY_AUDIT</code> reports the number of application-log rows processed once; it does not count distinct credentials or token copies. Failed application-log writes emit <code>POOL_APP_LOG_WRITE_FAILURE</code> with a count and no driver error text. The supervisor forwards only those closed numeric signals.

The purge removes the live database's diagnostic copies. Existing database backups can retain earlier copies until normal backup cleanup removes them. Restoring an older backup requires the privacy step to run again.

CI builds the candidate <code>runtime</code> from this Dockerfile and <code>legacy-runtime</code> from its historical baseline. Released binaries without plugin support need that baseline's supervisor; the candidate requires the veto plugin to answer continuously. The upgrade regression first reproduces the leak with the released binaries, then checks the purge, a forced failure, an old writer and another boot against a disposable PostgreSQL database. It scans raw diagnostic rows, files and container logs before fixture redaction. Authentication storage and the explicitly retained replay cache are separate from these diagnostic sinks.

The application-log proof also builds the merged usage-privacy baseline from commit <code>b35314687e8972f64d7c1c3c73a1492a50fb7bac</code>. It submits a response-bearing application log over Home's real mTLS RESP connection, reproduces the retained row after the usage purge, then proves guarded writes and bounded cleanup through a failed batch, SIGKILL and another boot.

## Routing and model catalog

The image explicitly sets round-robin selection, session affinity with a one-hour TTL, and three additional request-retry rounds. It tries all eligible credentials per round and caps cooldown wait between rounds at 30 seconds. Home owns quota/error cooldown and automatically fails over when a bound credential becomes unavailable. Upstream defaults are round-robin, affinity disabled, and three retry rounds.

Home's public <code>GET /user/models</code> returns every model the cluster can currently serve, with literal model IDs, providers, modalities, and published capabilities. It does not provide a complete service-tier support matrix.

Authenticated <code>GET /user/models/accessible</code> returns the subset allowed by the user's API keys and, when pricing is configured, <code>pricing.providers[].tiers[].service_tier</code>. These values describe configured pricing rules, not a guaranteed complete list of upstream speed options. Do not infer an unlisted speed tier from a model ID.

Authenticated <code>GET /v1/models</code> lists the models allowed by the calling key. Clients that consume the richer backend catalog can request <code>GET /v1/models?client_version=cpa</code>. Basalt passes both responses through unchanged. It has no provider-specific tier table or catalog adapter.

Known limitation: the pinned backend does not expose a complete non-Codex speed-tier matrix, including Claude Fast discovery. Basalt exposes whatever the backend can report today; it does not infer missing tiers or account eligibility. The gap is tracked in [CLIProxyAPI#6928](https://github.com/router-for-me/CLIProxyAPI/issues/6928) and [signalbox#1409](https://github.com/JustYannicc/signalbox/issues/1409). This limitation is accepted for the current release and does not hold the container, routing, or affinity delivery.

## Outgoing routes

A credential whose owner routes it carries a SOCKS5 proxy, <code>socks5://&lt;route id&gt;:x@127.0.0.1:20990</code>: a per-key <code>proxy-url</code> or a per-auth <code>proxy_url</code>. The controller writes these. <code>route_peer.py</code> treats the username as the route id. It opens the home-peer WebSocket wire to <code>route-peer.internal/route/&lt;id&gt;</code> and forwards the CONNECT unchanged, so the route's gateway resolves the name, never this container. If the tunnel can't open, or it closes before the gateway answers, the call is refused with <code>0x02</code>, never dialled directly. The node's error answer for that refusal names this address, and the controller replaces such an answer with <code>route_down</code> before it reaches a caller. A refusal inside an answer already under way, such as a WebSocket or a streamed <code>2xx</code>, is not rewritten.

The pool never sets the node's global <code>proxy-url</code>: an empty per-credential value inherits it, so it would route credentials that Home creates and that nobody routed. <code>route_peer.py</code> repeats the PeerWire handshake rather than changing <code>home_peer_wire.py</code>, because that file is bundled into retained Homes by hash.

## Compatibility caveat

The selected Home release declares a CLIProxyAPI module dependency older than the separately pinned node release. Upstream publishes no compatibility matrix for this pair. The local Docker/PostgreSQL integration exercises bootstrap, a synthetic provider stream, affinity, spreading, quota failover and restart persistence with this pair. Real-subscription acceptance remains separate.

## Recovery after a runtime Home failure

After a healthy generation, an unexpected Home exit code 1 permits at most two
replacement Home/node launches per supervisor lifetime, after 1 second and then
5 seconds. A recovery episode has one 180-second deadline across teardown,
backoff, management calls, health checks and terminal cleanup. Operations reserve
three seconds of that same deadline for forced termination. Home output must drain
before recovery eligibility is decided; a buffered policy fuse stays terminal. A healthy interval never resets the
launch budget. Startup failures, node failures, signal exits and policy fuses
keep their existing terminal behavior. Recovery never imports an empty database.

Readiness is false during replacement. Each replacement has a new boot identity
and needs fresh native-policy and Home/node health; old probes cannot grant its
lease. Requests in flight can fail. Recovery uses normal startup configuration
and node enrollment, without changing Home/Node patches or request handling.

`POOL_HOME_RECOVERY` records contain only the closed state `attempt`, `recovered`
or `exhausted`, attempt number, delay seconds and elapsed milliseconds. Every
failed child retains its normal exit receipt. Exhaustion leaves readiness false,
emits `POOL_RUNTIME_FAILURE` and exits the container with code 1. The lifetime
budget is in memory; a platform container replacement starts a new budget.

Home database v15 adds the per-pool account selection policy. Take a full PostgreSQL backup before deploying the migration. Existing pools default to reset-aware selection; account rows, memberships, quota readings and credit policies are retained. A saved balanced choice survives repeated boots.
