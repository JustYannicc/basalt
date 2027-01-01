# Production operations

Use this workflow when a repair needs the deployed application's database access.
It runs a reviewed, named operation through the Cloud runtime using the existing
deploy signing and encryption keys. Actions never receives a database URL.
There is no SQL input.

`Production operations` runs only by manual dispatch on `main`, under the existing
`production-release` environment. Dispatches run one at a time. Inventory, backup
and dry-run inspection use a read-only repeatable-read transaction. Only a
registered migration can write, in a serializable transaction.

## Read an inventory

Create a recipient locally. The command prints a public key; the private key stays
in the specified file with mode `0600`.

```sh
node scripts/production-ops/artifact.ts recipient /private/path/ops-recipient.pem
```

Dispatch `production-ops.yml` on `main` with `action=inventory`, the public key as
`recipient`, `request={"organization":"<organization-id>"}`, and one selection:

- `organizations`: the selected organization's member IDs, email, roles, linked
  sign-in providers and email verification.
- `accounts`, `pools`, `app-links`, `retired-tokens`, `departures`, `workflows`,
  `schedules`, `reporters` or `receipts`.
- `pool-bindings`: saved app-scope selections in registered pools, acquisition
  driver and revision, generation and identity comparisons, removal state and
  mirror readiness. Home references appear as a presence flag.
- `pool-locks`: holders and waiters for this organization's access advisory lock,
  with backend PID, lock mode, blockers and wait state. Use it to distinguish a
  blocked read from a membership refresh that completes but stays dirty.
- `connections`: the organization's account connections as metadata only: ID,
  provider, target app and requirement, stored status, whether it has expired,
  whether it produced an account (new, reconnected or reused), and its created
  and expiry times. Never the rest of its state, its sign-in attempt or account.
  A pending connection past its expiry reads `pending` with `expired: true`.
- `connections-summary`: the same connections counted by status, expiry, target
  app and provider, with the first and last creation times. Use it when the
  organization may have more connections than the row bound.
- `tool-call-traffic`: each of the organization's accounts with every hour of
  tool calls still stored for it: hours with a count, requests, failures, and
  the latest counted hour and success. Hours past retention that no later call
  pruned are included. Counts only, never a call's input or result. A missing
  counts table fails the run with SQL state class `42`.
- `retained-frameworks`: every retained version associated with this organization's
  apps, including inactive versions and configured copies. Fixed SQL checks both
  app and version ownership. `rows` groups exact framework version, SHA-256 and
  protocol tuples with distinct version counts and app IDs. `builds` lists each
  build pointer, associated version and app IDs, and its completeness. `frameworks`
  lists only key, size, etag and upload time for objects under `frameworks/` in
  the existing EU AppBuilds bucket, including currently unreferenced frameworks.
  No app names, source, compiled modules or raw bodies leave the Worker.

The retained-frameworks reader consumes bounded record bodies inside the Worker.
Format 2 supplies its recorded framework identity and protocol. Legacy records,
with format 1 or no format marker, supply only their protocol and inline modules.
The reader hashes only string `node_modules/apps/*.js` modules using the retained
storage's canonical hash and requires exactly one framework object with that hash.
It never evaluates modules, compiles an app or reads its source manifest to guess
a version. Missing, unreadable or malformed records, missing framework modules,
and missing or ambiguous framework identities appear as fixed per-build incomplete
reasons with `complete: false`. Resolved tuples in such a result are partial;
check the overall `complete` field before relying on the inventory.

The workflow reads at most 64 distinct builds per request and saves each encrypted
page before requesting the next. Copied apps and inactive deployments remain in
the inventory. A sealed continuation binds the organization, release, database and
page chain. Changed associations or framework metadata refuse the inventory. Cumulative page checksums must match the original reference snapshot, even if a temporary edit is later reversed.
Decryption requires every page in order before producing a complete combined inventory.

Each page refuses above 2,000 SQL associations or 2,000 framework objects,
three metadata pages, 8,000,000 bytes per record, 32,000,000 total record bytes or
18 seconds of R2 inventory work within the unchanged 25-second request deadline.
Each attempt reserves its allowed bytes before
reading. Successful reads refund unused bytes and confirmed absences refund the
whole allowance; failed reads retain it, so repeated partial failures cannot bypass
the total bound. Stream bytes are bounded before accumulation, even if the reported
object size is wrong. An owned native reader initiates cancellation without awaiting
the provider's cancellation promise and releases its lock on interruption or refusal.
An invalid listing, unavailable
binding or exceeded bound refuses the selection instead of returning a truncated
result. R2 metadata and the SQL snapshot are separate observations; a concurrent
deployment can leave an unreferenced framework in the listing.

`retired-tokens` uses the same recorded pool-app, personal placement and exact
provider provenance as host-managed pool-access rows. Labels do not identify
these accounts. Before a retirement GO, compare every dry-run account ID with
the corresponding visible Accounts row.

The workflow's artifact `production-ops-<run ID>` contains `operation.json` and a
safe `summary.json`. Paged inventories retain encrypted responses under `pages/`,
including completed pages when a later request fails. A failed page stops the run;
it does not produce a combined `operation.json` or retry the request.
Inventories and backups are encrypted before leaving the
runtime; do not paste their decrypted contents into public logs or issues.

A failed run still uploads `failure.json`. Its fixed category and phase locate
the failed boundary; a SQL failure can include its two-character SQL state class.
Retained inventory includes an allowlisted `reasonCode` in that receipt, the workflow
error and its summary, without object keys or provider messages.
Known provider-adoption refusals, defects and interruptions have distinct categories.
The cause kind records whether a failure, defect or composite cause reached the boundary.
Use this receipt when deciding the next diagnostic step. It contains no raw error
message, response, SQL statement or credentials, and does not authorize a retry.

Download the artifact, then decrypt its inventory into a private local file:

```sh
node scripts/production-ops/artifact.ts decrypt /private/path/operation.json /private/path/ops-recipient.pem https://app.signalbox.run /private/path/inventory.json
```

A selection exceeding its row or byte bound fails; it never claims to be a
complete truncated inventory. An absent table or unknown selection also fails.
Executor database operations require an existing organization ID in their signed request.
There is no global inventory or discovery fallback.

## Remove reviewed Home imports

`home-agent-import-removal-v1` runs in the pool Worker against Home, separately
from the Executor database migrations below. Its request names `organization`,
`pool`, exactly four `remove` entries with `id` and `provider`, and one `retain`
entry with `id` and `provider`. IDs must be distinct UUIDs. Every membership
referencing a removed credential must belong to that pool, or the operation
refuses. It never selects credentials by name or provider alone.

Run `action=backup` first. The encrypted artifact contains exactly those four
complete Home credential rows and their referencing membership rows. Full rows
remain JSON text so bigint and decimal values survive recovery. The retained
credential contributes only an in-database checksum, never its credential data.
Keep the uploaded artifact and recipient key before proceeding.

Then run `action=migrate`, `mode=dry-run`. This saves another encrypted backup
and an encrypted plan with the exact IDs, membership IDs and row checksums.
Apply uses the successful dry-run dispatch and exact GO described below. It
refuses changed rows, a different database or deployed source, and expired plans.
Home's supported credential DELETE writes its versioned tombstone and reloads
the runtime. The operator then removes the reviewed memberships and verifies
their absence and the retained credential's unchanged checksum. Model serving
is verified separately through the normal pool endpoint.

The pool persists a started receipt before the first DELETE. A failed or uncertain
apply is never retried automatically. Use `action=inventory` with the original
request and `plan_sha256` to inspect its encrypted receipt and current row state.
A completed replay verifies without repeating DELETEs. An incomplete receipt
blocks fresh normal applies, including plans with unchanged rows. Restoring the
encrypted rows needs its own reviewed operation and GO.

For removal recovery, use `selection=home-agent-import-recovery-v1`,
`action=prepare`, the original exact request, `source_run` set to the original
successful dry run, and `plan_sha256` set to that original plan's hash. Preparation
is read-only. It verifies the original plan, backup checksum and incomplete receipt,
then returns a fresh encrypted backup and expiring recovery plan. Review the exact
row hashes, retained checksum and any already-deleted rows before obtaining GO.
Token refreshes can change a credential row; they require review of its fresh hash.

Apply that recovery with the same recovery selection and request,
`action=migrate`, `mode=apply`, `source_run` set to the successful preparation run,
and the new recovery plan's exact hash and GO. Readiness finishes before each
DELETE's 10-second deadline starts. The runtime rechecks the approved snapshot
after readiness, before sending a DELETE.

Recovery preserves the original receipt and writes separate linked progress.
Already-verified tombstones are skipped. A failed recovery is not retried with
the same GO: prepare again from the original successful dry run, review the fresh
plan bound to the latest recovery receipt, and obtain a new GO. This reconciles
committed deletions whose acknowledgements were lost. Inventory of the original
plan exposes the latest recovery plan hash; inventory of that hash exposes its
progress. Successful replay verifies completion without repeating deletions.

Removal failures retain the actual phase, fixed error code, elapsed milliseconds
and selected row ID. A Home HTTP failure also retains its status and an allowlisted
Home error code. Readiness and DELETE timeouts are distinct from precondition
refusals. Raw response bodies, exception text and tokens stay out of these receipts.

## Certify a history import

`model-history-import-completion-v1` records, in the pool Worker, that a usage import
into the pool's history is complete. Only the history database is touched. Nothing
it reads or answers is a secret or an ID, so nothing is encrypted and `recipient` is
not used.

On the machine that holds the frozen export and its accepted manifest, make the
completion selection with the manifest proof (`scripts/usage-import-completion.ts`),
then turn it into the request:

```sh
node scripts/production-ops/import-completion-request.ts /private/path/selection.json
```

The request names the pool and source only by the digests the certificate is
stored under, because a workflow input is printed in the run's log. It holds
exactly `poolScope`, `sourceScope`, `afterSourceId`, `upperSourceId`,
`verifiedRows`, `frozenFrom`, `frozenTo`, `manifestDigest`,
`accountMappingDigest` and `idsDigest`. Any other key, the pool's own ID included,
is refused before any call, and so is a live capture source. The lane never needs
the export: the pool reconciles the request against the stored rows themselves. It
cannot check the manifest and mapping digests, which come only from the proof, so
run the proof over the right files before dispatching; for a later top-up, include
the earlier import's manifest as the proof requires.

- `action=inventory` reads whether a certificate exists for that scope, what it
  covers, and whether it is exactly this request. It writes nothing.
- `action=migrate`, `mode=dry-run` reconciles and plans. **It writes progress**: up
  to 256 rows in `basalt_model_import_reconcile`, which it deletes and starts again
  when the source has grown since they were stored. Each call stays inside the
  pool's history session, so the run repeats calls, up to 600 or 22 minutes. A
  source that changes again after one restart is refused with `source_changed`.
  The optional input `pace_seconds` sets the pause between those calls, in whole
  seconds from 2 to 60, with 6 as the default; after a session deadline the wait
  is never shorter than the pace. Any other value is refused before any pool
  call, for every action of this operation, and the dry run prints the pace it
  runs at once. One range is about 1/256 of every history row, fetched from
  storage; on a fast database a call reads it in well under a second, so the
  pause, not the read, sets how hard the dry run presses the database. A longer
  pause spreads the same reads over more time; it changes when ranges are read,
  never what is read or stored. Dispatch it with `-f pace_seconds=<seconds>`
  beside the dry run's other inputs; verify and apply do not pace, but still
  refuse a bad value. A dispatch that ends with fewer ranges stored than the one
  before it means the source changed between them: stop, and find what writes
  into it, before dispatching again.
  Progress is kept between runs; dispatching the same dry run again continues it.
  The run succeeds only with a plan an apply can record. Otherwise it fails and
  names each value that differs, with the expected and observed counts or digests.
  Reconciling reads every history row once: each call reads one of the 256
  ID-prefix ranges (1/256 of the whole table, every source), or more while they
  fit its budget, in statements of about a thousand rows. No call counts the source. The plan and the apply
  read only the stored ranges and a change mark. On the smallest database size
  run it in a quiet hour.
  It refuses with `table_too_large` before reading when the table is estimated
  past the size one range per call can read, and with `unguarded` while the usage
  rollup's insert trigger, which keeps the change mark, is missing or not enabled
  for every session. A call the pool cannot answer names its cause, phase and
  elapsed time in `failure.json` and in the run's error line.
- `mode=apply` takes `source_run` set to that dry run, `plan_sha256` set to its
  `planSha256` and `go` exactly `GO <plan_sha256>`. It re-plans under an advisory
  lock in one REPEATABLE READ transaction, refuses when the plan changed, writes
  the one row in `basalt_model_import_completion` and reads it back. It writes
  nothing else, progress included. A repeat of an applied plan writes nothing and
  answers `repeated: true`; once rows were added since, it is refused instead.

A dry run holds the production-ops concurrency group for as long as it runs, up to
30 minutes. Another dispatch waits, and GitHub keeps only one waiting run, so a
third dispatch replaces the second.

## Prepare a repair

A migration lives in the static `production-ops/migrations.ts` registry. Its
module declares affected tables and implements inspect, apply and verify. It
receives the existing SQL service, with no provider HTTP calls during apply.
Network identity proofs belong to a separate registered `prepare` operation.
They must retain the exact account generation and saved-grant fingerprint.

Use `action=prepare` with its registered selection when a migration requires such
proofs. Decrypt that output privately and include the prepared, non-secret proof
in the migration request. Tokens and credential references never belong in
workflow inputs.

Use `action=prepare`, `selection=google-client-diagnostics` with
`request={"organization":"<organization-id>","accounts":["<exact-account-id>"]}`
to distinguish operator-client availability from saved Google client provenance.
The encrypted result contains `configuredClientAvailable` and an account-ID map
of booleans: `savedClientPresent` means the saved authorization client ID exists,
`firstPartyRegistrationMatches` means the saved registration names `google`, and
`clientIdMatches` compares the saved ID with the configured Google client's ID.
The flags are independent; no ID value, secret or token is returned. The operation
accepts 1–50 distinct exact accounts in that organization and uses a SQL read-only
transaction. It makes no provider request, refresh or account change. These flags
do not establish grant health or authorize a reconnect.

For a standalone encrypted snapshot use `action=backup` and select `accounts`,
`pools`, `departures`, `reporters`, `workflows` or a registered migration name.
Snapshots retain the complete affected tables as an encrypted restore superset;
inventory and migration row access stay within the selected organization.

For a repair use `action=migrate`, `mode=dry-run`, the registered migration name,
its exact non-secret JSON request, and your public recipient key. The response
contains an encrypted affected-table backup and an encrypted plan. The plan binds
the target, database, deployed source commit, module revision, exact request,
row keys and before/after hashes, plus the encrypted backup checksum.
The organization is part of the signed request and plan hash. The runner checks
declared row ownership before apply and before verification, including replay.
Row keys must match the table's stable identity exactly. App-link identities include
the nullable subject. Foreign credential, app, account and subject references are
refused. Writes that move a row outside the organization roll back. Global auth and
provider rows may be backed up but cannot be changed by an organization repair.

The successful workflow upload must finish before apply. Download and decrypt
`operation.json` to review the plan and exact IDs. To decrypt the backup, copy its
`backup` object into a private JSON file and use the same decrypt command. Keep
that snapshot and recipient key available for recovery. A snapshot alone is not
a verified restore. Restoring data needs its own reviewed operation and GO.

## Repair a stale pool registration

After the operation is deployed, select `pool-association-repair-v1` with
`action=migrate`, `mode=dry-run`, and an exact request:

```json
{"organization":"<organization-id>","slot":"<metadata-slot-id>","app":"<recorded-app-id>","actualOwner":null,"operation":"clear"}
```

`actualOwner` must match the app's current owner exactly, or be `null` when the
app is absent globally. A valid organization-owned association refuses. The
encrypted plan shows the slot before and after as exact JSON text, the full organization row
hashes and dependency hash. Review it and use the standard saved-plan apply
with an explicit GO for those IDs and checksum. Apply refuses any changed row
or dependency and records one transaction receipt. Replay verifies without
repeating the write.

`clear` removes only that registration. Existing reconciliation treats a
missing app as deliberate deletion; clearing can allow a fresh default pool
on a later setup job. Decide that consequence before approving it.

For a proven replacement, use `operation=repoint` and add
`"replacement":"<existing-replacement-app-id>"`. The old app must be absent
globally. The replacement must already belong to the organization and recorded
creator, use the exact saved deployment and code lineage, and have no other
registration. A recorded account or token-key version refuses because an
app-bound credential cannot be inherited safely. This branch changes only the
app pointer and preserves the rest of the slot. Missing provenance refuses;
it never reconstructs apps or moves ownership. Journal activation does not
run this repair automatically.

## Adopt Cloudflare accounts into the Cloudflare family

An app keeps its provider ref when a version only adds OAuth scopes, so a
Cloudflare app installed before the full-scope declaration still holds the ref
its first definition derived. Every app that declares Cloudflare now derives
the family's canonical ref, so those apps cannot link the older accounts.
`cloudflare-family-adoption-v1` moves one organization's accounts and the
versions that name the retained ref onto the family ref:

```json
{"organization":"<organization-id>","from":"<retained-provider-ref>","to":"<family-provider-ref>","accounts":[{"account":"<account-id>","generation":<credential-generation>}]}
```

List every account still under `from` with the `accounts` inventory. The
selection must be exact. Take `to` from the requirement of an app that already declares the
current Cloudflare provider. The runtime derives the family ref from the host's
Cloudflare declaration, refuses a `to` that differs, and refuses a `from` whose
stored definition is a different provider. An organization with several
retained Cloudflare refs needs one adoption per ref. It also refuses a sign-in
still in progress, an acquisition outside the selection and an OAuth client
saved under the retained ref. The dry run lists each account, version,
connection and acquisition with its before and after hashes, the apps whose
versions move, the links it keeps and the apps already on `to` that start
offering the moved accounts. Review those app IDs before the GO.
Account IDs, credentials, generations and links never change; provider rows are
only read. Apply with the standard saved-plan GO. Inside the GO every written
row must match its planned hash and every kept link must still exist and
resolve to the family ref. The check after commit and any replay only require
that the moved rows still name the family ref and that nothing in the
organization, links included, names `from`, so renewals, renames, unlinks and
apps moving to other providers after the GO don't read as a failed migration.

It refuses `declaration-not-family` while an app whose active version names
`from` still declares the first Cloudflare definition: a copy of that app, or
that source deployed as a new app, would derive `from` again. Update those apps
to the current catalog version first (the update keeps `from`, so the GO still
moves them), then dry-run again. A new app built later from a source that
declares the first definition, for example a copy of a version rolled back to
it, derives `from` again and needs another adoption.

A deploy that read the app's active version before the GO commits could write
`from` back. Run the GO only once every server runs the release that carries
this migration, so no deploy still runs the code from before it. The dry run
and the GO itself (the apply re-inspects inside its transaction) refuse while
either of these is true, read from the same database:

- `release-in-flight`: a release's catalog app sweep for the organization is
  still `queued` or `running` (`hosted_provisioning`, ID prefix
  `basalt-catalog-apps:`). Wait for it, then dry-run again.
- `deploy-in-flight`: an app whose active version names `from` has reserved a
  deploy that has not activated (`executor_apps.deploy_sequence` is above
  `activated_sequence`). Wait for the deploy to finish, then dry-run again. A
  deploy that failed keeps reading this way until the app's next successful
  deploy; update the app once, then dry-run again. Activating a version also
  clears it, without finishing the deploy.

The GO also takes the row lock of every app that owns a version it moves, so
deploys and activations of those apps wait for it and then read the moved
versions. It takes the organization's access lock without waiting and reports
busy when a link change holds it; retry the GO. An API-token account a person
adds for an app's requirement locks that app and re-reads the requirement in
its own transaction, so one saved around the GO is refused rather than saved
under `from`; the person adds it again. Deploys choose provider refs again under that lock, from the version
they built on, so a deploy that read `from` before the GO writes the family ref
after it. The GO is done
only after two more dry runs with the same request and `"accounts": []`: one
right after the GO, and one after the first deploy of the organization's
Cloudflare apps that finishes later (the next release's catalog sweep, or an
update). Each must report `changes: 0`. Any other result means something names
`from` again: `account-set-changed` means an account was saved under it (list
it with the `accounts` inventory and adopt it with a new exact selection), and
a plan with changes lists the versions to move; review it and GO it. Two
refusals mean the check could not run rather than that something names `from`:
`family-ref-changed` (a release changed the shared Cloudflare declaration, which
ships with its own adoption) and `retained-provider-not-family` (another
organization's deploy changed the shared provider row under `from`). Then read
the `accounts` inventory and the `pools` backup for rows that still name `from`.

## Retire redundant Google bindings

Use `google-duplicate-bindings-v1` with
`{"organization":"<organization-id>","pairs":[{"remove":"<legacy-account-id>","retain":"<verified-account-id>","identity":"<verified-identity-id>"}]}`.
Select at most 20 disjoint pairs. The verified replacement must already cover
every app selection with the same provider, method, host policy and placement.
The operation refuses active workflow or webhook consumers, acquisitions,
pending connections and shared legacy grants. Webhook registration also locks and
rereads newly referenced accounts before recording secondary dependencies, so a
concurrent retirement cannot leave an orphaned selection. Labels never establish identity.

Review every deletion in the signed dry run and retain its complete affected-table
backup. The ordinary `accounts` backup does not cover all retired check and source
history. Deployment only registers the operation. Apply still needs GO for the
exact plan. Retirement deletes the selected redundant bindings and their own
grants locally, preserves verified replacements, and never revokes Google consent.

## Remove abandoned account connections

Use `account-connection-retention-v1` with
`{"organization":"<organization-id>","expiredBefore":"<UTC timestamp, e.g. 2026-11-05T00:00:00Z>"}`.
It selects that organization's connections that never produced an account and
expired before the cutoff: the `connections` inventory rows with
`produced_account: false`. The cutoff must be at least 24 hours old, so a
connection that can still complete is never selected, and the reviewed set stays
fixed while time passes. A plan holds at most 200 connections; for a larger
backlog, choose an earlier cutoff first, then repeat with later ones.

Back up with `action=backup` and the migration name first. Like every migration
backup, including the one the dry run saves, it is the runner's whole-table
snapshot of the connection, sign-in attempt and connection access tables, across
all organizations, bounded at 10,000 rows per table and 8 MB. A large backlog can
therefore refuse at the dry run; check the row counts with the
`connections-summary` inventory first. The dry run lists each selected
connection and its access row by exact ID and row checksum. A shared sign-in
attempt is listed once, on its last selected connection. The other selected
connections sharing it show `attempt: null`; this means the attempt is listed
on that last connection, not that they have no attempt. An attempt also named by
a connection outside the selection refuses.
Apply, with GO for that exact plan, removes the listed attempt, then the access
row, then the connection. Each shared attempt is deleted once, with its last
selected connection. Apply refuses if any reviewed row changed or the selection
differs.
Completed connections and every account stay.

The same rule can run daily on its own. Setting the server's
`EXECUTOR_ACCOUNT_CONNECTION_RETENTION` to `true` turns it on; unset, nothing
runs. When on, it removes up to 500 such connections a day across all
organizations, each more than a day past its expiry, sign-in attempts first. An
attempt also named by a connection outside that daily batch stays with that
connection; the reviewed operation refuses the same shared attempt.

## Apply the reviewed plan

`released-interactive-retirement-v1` repairs one exact completed connection whose
retirement state is exactly `{ "removed": false }`. Back up that migration's
tables first. Use `prepare` with selection
`released-interactive-retirement-proof-v1` and the reviewed account, connection,
organization, actor, provider, method, generation, acquiring app/version and
reference checksum. Copy only the returned `snapshotSha256` into the same request
for the migration dry run. The reference itself stays inside the runtime.

The dry run proposes one connection update. Apply performs another Home read,
verifies the decrypted account reference, then rechecks the complete saved rows
under locks before removing only the released marker. Active or expired lease
objects, successful removals, ambiguous connections, changed rows and unavailable
Home references refuse. Credentials, account metadata, links and all other
provenance survive. Receipt replay verifies the committed result without repeating
the repair. After the repair, provider adoption needs a separate dry run with
current version bindings and its own GO.

Get the coordinator's GO for that exact plan hash. Dispatch the same migration
and request with `mode=apply`, `source_run` equal to the successful dry-run run ID,
`plan_sha256` equal to the reviewed plaintext plan checksum, and `go` exactly
`GO <plan_sha256>`.

The CLI verifies that the source was a successful main-branch dispatch of this
workflow and that its downloaded backup matches its checksum before sending
anything. The runtime refuses changed requests, deployments, revisions,
databases or inputs, and plans older than one hour. Database binding uses the
normalized direct origin and the connected database's identity, checked again
inside the write transaction. Credentials, URL options and Hyperdrive's temporary
proxy address do not identify the database. Password changes alone preserve its
database binding.
The migration bootstrap gives each database a persistent random UUID. The binding
includes that UUID and the connected login's role OID, plus the cluster identifier
when its query succeeds. This identifies the same dataset lineage. A byte-restored
clone can retain the UUID and catalog OIDs, so it can match when the server
identifier is unavailable. Apply still rechecks every reviewed row, scope and
stable key, with a plan younger than one hour. Fresh databases, different logins
and changed reviewed data are refused. Plans made before this identity format
was deployed require a fresh dry run. Existing
receipts keep their plan and backup hashes; no receipt schema changes.
It re-inspects inside the write transaction and verifies before and after commit.
A failed in-transaction verification rolls back the writes and receipt together.

There is no automatic retry. If an apply fails or its result is uncertain, run
`inventory` with selection `receipts` and inspect the exact plan hash privately
before deciding what to do next. A repeated, still-valid committed plan returns
its receipt and verifies again without replaying its writes. If the deployment
or plan validity changed, use the saved receipt and backup to prepare a reviewed
follow-up. Do not invent a new plan merely to repeat an uncertain mutation.

## Rotate identity after a restore

After restoring a database, rotate its identity row before running any
production-ops plan. Use the database connection authorized by the restore
procedure and run this transaction on the restored database:

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10s';
UPDATE production_ops_database_identity
SET id = gen_random_uuid(), created_at = now()
RETURNING id;
COMMIT;
```

Confirm that the update returned exactly one UUID. This invalidates pre-rotation
plans. Run a fresh dry run and obtain GO for its new plan hash. The workflow has
no arbitrary SQL action; this step belongs to the authorized restore procedure.

## Prove the migration boundary locally

After preparing the pinned upstream and its E2E assets, run
`node scripts/production-ops/prove-scope.ts`. It temporarily registers a synthetic
migration while the normal managed Cloud suite exercises signed dry-run, apply,
verification and replay requests. The disposable database first proves that the local checkpoint-plus-queue reader sees an unprojected entry, then runs the registered journal activation CLI and retains its prepared/active readback in `change-journal.ndjson`. These acceptance proofs cover activated operation; the separate PostgreSQL contention control preserves the known prepared-mode account-connection failure. Ordinary startup still prepares only. Runner-only controls vary passwords and logins,
switch the real SQL binding to another database with equivalent rows, and change
the declared origin or release. Signed requests still use the real HTTP handler
and SQL transactions. It restores the original registry, connection and release
declarations and removes both fixture modules afterward. The fixture
modules are never part of a carried patch or a deployment.
