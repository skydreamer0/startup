# Isolated recovery preflight (#200, #201)

For the Mac mini deployment target follow [ADR-011](../../infrastructure/adr/adr_011_production_deployment.md) and [same-version host gates](../../infrastructure/standards/production_runbook.md#mac-mini-rc2-gates). A Linux extraction, native PostgreSQL rehearsal or successful file check alone is not a Mac mini Compose store restore.

This directory verifies recovery evidence, not deployment readiness. The first
manifest version still works. Callers must own an immutable, isolated bundle and
have an independently captured asset reference inventory from PostgreSQL. A hash
of declared files is not a proof that all required original assets are present.
A mismatched application revision, schema, missing original, or extra declared
asset is a failure before promotion. Untrusted dumps are not accepted by the
rehearsal.

Run on a non-root Linux/POSIX test host with PostgreSQL 15 installed. The test
does not need Docker, cloud services, an application server, DB credentials, or
network ports:

```sh
node --test systems/enterprise-admin/scripts/recovery/{verify-manifest,check-restore-evidence}.test.mjs
node systems/enterprise-admin/scripts/recovery/synthetic-rehearsal.mjs /absolute/postgresql/bin "$(git rev-parse HEAD)"
```

The rehearsal creates two temporary PostgreSQL clusters with private Unix
sockets. It creates all source fixtures itself and permits no source writes
between making the attachment copy and sealing the dump. It uses an ordinary
PostgreSQL custom-format archive and restores transactionally to an independently
initialized empty database. It verifies restored command/receipt facts and
references from SQL plus original file sizes and SHA-256 hashes. It injects a
missing original and a command outside the backup boundary: neither can lead to
a new write or dispatch decision. Success is emitted only after both owned
instances stop and temporary data is removed. The report timings measure this
small synthetic fixture, not store RPO/RTO.

`inspectRestoredCommand` only classifies evidence. The real caller must use
a trusted lookup that first enforces the existing cashier/tenant/store
authorization. A matching prior success can be read, not rerun. Missing,
pending, uncertain, or out-of-scope results must stay unresolved. The tool does
not attach the hold to the application, allow writes, dispatch externally, or
implement a database fencing protocol.

The first synthetic rehearsal above is not the latest restore implementation: the [coordinated PostgreSQL + READY restore](#coordinated-postgresql--ready-original-backup-and-fresh-held-restore) below uses actual READY references and a held target. Operational fencing, external trust in the expected backup digest, independent same-version recovery on the target hardware and approved return to service remain separate. Never copy live PostgreSQL data files, promote a test database, or substitute synthetic artifacts for a store backup.

PostgreSQL references: [pg_dump](https://www.postgresql.org/docs/15/app-pgdump.html),
[pg_restore](https://www.postgresql.org/docs/15/app-pgrestore.html).

## Application startup and read-only hold acceptance

This increment wires the hold into the existing server and V2 receipt routes;
it does not perform restore, promote a backup, or authorize production use.
An operator-managed database comment `pharmacy-recovery-hold:v1:<64-hex>` and
an independently set `PHARMACY_RECOVERY_GENERATION` must match. Neither is
exposed to HTTP; a marked database without matching startup configuration
cannot fall back to ordinary mode. Existing unmarked, unconfigured databases
retain their behavior. A PostgreSQL role must be restricted and effectively
read-only in addition to meeting the existing runtime role check. A matching
generation alone does not permit reads or writes. For V2 reads, an independent
`PHARMACY_RECOVERY_READ_GRANTS` authority can supply the matching generation,
canonical short expiry (at most 15 minutes ahead), and exact tenant/store/actor
tuple and command kinds. The existing signed auth and live database permission
checks still apply. Without these external grants, no held receipt result can
be read. Advancing the grant expiry or resetting the hold is not exposed as an
API. Grants are frozen at startup and expire; immediate external revocation
requires stopping/restarting the reader with a new grant set.

From `systems/enterprise-admin`, with locked backend dependencies, generated
Prisma client and PostgreSQL 15 available:

```sh
TSX_DISABLE_CACHE=1 node --import ./backend/node_modules/tsx/dist/loader.mjs \
  scripts/recovery/runtime-hold-native.mjs /absolute/postgresql/bin "$(git rev-parse HEAD)"
```

This uses actual application migrations, a restricted role, generated Prisma
client, the real Express routes, and synthetic signed credentials only. It
creates and deletes its own Unix-socket cluster and binds HTTP only to a
temporary loopback port. Old writers must be quiesced and the target isolated
before any restore; the marker isn't an atomic stop/drain for already-running
transactions. A writer transaction rechecking the marker is an additional
defense, not a live cutover fence. Worker dispatch and any provider settlement
or print reconciliation need their own verified gate and cannot be inferred
from the HTTP/SQL results. A live deployment, destructive restore, and any
activation/release remain out of scope.

### Keep normal Compose bootstrap out of a held database

The backend image starts only the HTTP server. Ordinary Compose starts the
separate owner migration and runtime-grants jobs before that server. It is not
a Recovery Hold or restore entry point, even if the final reader role is
read-only. The normal migration service first performs a read-only marker
check; explicit recovery variables, a held marker (including unsupported
marker versions), an unavailable database or a failed probe stop the service
before Prisma runs. The roles SQL also checks these conditions before creating
or rotating a login, seeding permissions or granting writes, including when
invoked directly or via stdin. `make migrate` uses the same guarded service.
The normal, unmarked and unconfigured sequence is otherwise unchanged.

This fail-closed startup check is for a target the owner has **already**
isolated and marked. The preflight and migration run in different sessions
and are **not** atomic with a concurrent database-owner marker change. Do not
use ordinary Compose, the owner login, migration, or runtime-grants to launch
a held reader; first retain existing writer/worker stop and reconciliation
requirements. This code does not let an HTTP caller mark or unmark a database.

The focused native test reads the actual Compose commands from YAML via Ruby,
build prerequisites are unchanged, and it replaces only the database connection
with a private Unix socket and the SQL mount with the checkout paths. It starts
no Compose service. Run on an isolated workstation with the backend already
built and its Prisma client generated:

```sh
node scripts/recovery/normal-bootstrap-native.mjs /absolute/postgresql/bin "$(git rev-parse HEAD)"
```

### First usable stock location (single-store, maintenance owner only)

After verified migrations and normal creation of the tenant, its primary store
and users, keep the application offline and use the **database owner**, never
the POS/runtime credential. Choose the existing tenant's primary store, an
explicit new lowercase UUIDv4, code and display name. No stock quantity, access
grant, secondary store, business policy, or implicit default is created:

```sh
psql -X -v ON_ERROR_STOP=1 -v tenant_id="$TENANT_ID" -v store_id="$PRIMARY_STORE_ID" \
  -v location_id="$LOCATION_UUID" -v location_code="$LOCATION_CODE" -v location_name="$LOCATION_NAME" \
  -f scripts/recovery/provision-first-location.sql
```

Supply an operator-authorized local DB connection outside the command (never
use repository example passwords). Repeating the exact inputs is safe; a
different, archived or ambiguous existing location, another store, a non-owner,
or Recovery Hold blocks this operation. Do not use it as a CRUD tool or to
override a suspended store. The same transaction provisions only the existing POS
WALK_IN (散客) system identity for this tenant. It preserves a matching ID; a
conflicting reserved identity, including one linked to a person, aborts the
whole transaction. It does not run the historical demonstration seed, create
example administrators or grant any sale/refund policy. Verify in Admin's receiving location selector
before opening for use. This is not tenant provisioning or permission policy.

Native regression: `node scripts/recovery/provision-first-location-native.mjs /absolute/postgresql/bin`.
Uses the locked backend Prisma CLI, or an identical checkout via
`PHARMACY_TEST_PRISMA_CLI`; set `PHARMACY_QA_TMPDIR` to an existing, short,
private local scratch parent if the platform's temporary path is too long.

### Coordinated PostgreSQL + READY original backup and fresh held restore

`ready-snapshot.mjs` is an operator-side POSIX recovery tool for PostgreSQL 15,
Node 22.12+, the app's packaged Prisma migrations and #270's private immutable
LocalOriginalStore. It uses the existing manifest verifier and Recovery Hold,
not a second file format or stock ledger. Both the SQL archive and images
contain sensitive data: use private, encrypted, service-owned storage, no
shared or cloud-synced directory. Authenticate the manifest digest independently
(e.g. an access-controlled operator vault). Never restore an untrusted archive.

**Backup.** Enter local maintenance: suspend ingress, POS writes, workers and
printing/dispatch; drain in-flight transactions; stop schema migrations, all
file cleanup/retention and version changes. The original store must publish
durable immutable bytes *before* writing READY; STAGED or unreferenced files
are not part of a completed backup. Use the verified source build's full SHA.
Supply canonical 0700 directories and a local maintenance owner with complete
database visibility, authenticated by a private Unix socket (not TCP or a URL).
The selected output path must not exist, with a 0700 parent:

```sh
node scripts/recovery/ready-snapshot.mjs capture "$PGBIN" "$SOCKET" "$PORT" "$OWNER" \
  "$SOURCE_DB" "$ORIGINAL_ROOT" "$NEW_BUNDLE_DIR" "$FULL_BUILD_SHA"
```

Capture drains a prior publication with a short PostgreSQL SHARE lock, pins a
repeatable-read snapshot, and uses that exact exported snapshot for migrations,
the READY reference query and pg_dump of all DB records (including receipts,
outbox/events and commands). The lock is compatible with pg_dump's read lock.
Immutable bytes are checked individually, the fenced transaction is closed,
then the manifest is sealed and its SHA-256 emitted. A failed attempt without a
trusted success digest is unusable. After success resume the original services
only per the operator's maintenance procedure. This is **not** automatic live
cutover; a table lock cannot stop an external print, payment, or network call.

**Restore/rollback rehearsal.** Use another fresh PG15 cluster initialized
with template0, private socket and no TCP or other login roles. Keep previous
release, source database and original directory untouched. Supply the build
that produced the trusted backup (including its original migration set) and
the independently saved digest. Never roll back a changed business DB with
downward destructive schema edits.

```sh
node scripts/recovery/ready-snapshot.mjs restore-held "$PGBIN" "$FRESH_SOCKET" "$PORT" "$OWNER" \
  ph_restore_candidate "$NEW_PRIVATE_ORIGINAL_ROOT" "$BUNDLE_DIR" "$FULL_BUILD_SHA" "$TRUSTED_MANIFEST_SHA256"
```

The tool will not replace an existing DB or image directory. It marks the new
DB in hold **before** restoring, validates migration checksums against the
checkout, independently enumerates restored READY records with filtering by RLS
forbidden (partial inventories are errors), and checks actual restored original
bytes. This detects a file and its manifest entry disappearing together.
Neither success nor failure promotes the candidate: the DB stays marked; do not
use the regular Compose startup, call the bootstrap, resume workers or resend
uncertain commands. A failed target may contain confidential partial evidence;
quarantine it, never repurpose it for operation. Reconcile the missing time
window with independently trusted source and external facts before any separately
authorized cutover. A HOLD result is not a successful production rollback, and
this tool does not provision other readers, initiate external effects or copy
global cluster roles/secrets. A source build SHA is an operator-supplied identity,
not evidence of which executable is currently running.

**Known boundaries.** In-place rollback, external settlement reconciliation,
encrypted off-host storage/key recovery, live stop/drain orchestration, service
repoint/health/readiness, production roles, Windows-native original-store ACLs
and full appliance installation are separate acceptance items. Do not expose
the development Compose database or use its example passwords for a real store.

**Rerun with synthetic data, no network:**
`node scripts/recovery/ready-snapshot-native.mjs /absolute/postgresql/bin "$(git rev-parse HEAD)"`
starts and removes three owned socket-only clusters; previous migration → current,
a contending publisher actually observed in pg_locks (not a sleep), corrupt bundle,
original rollback inventory and held pending command checks. No real store data.

### Held original audit

This optional #194 check runs only on one authorized, private, quiescent
`restore-held` copy. Keep the database in Recovery Hold with all other clients
disconnected. Use the same trusted PostgreSQL 15 binaries, migration set, Unix
socket, owner and build as the successful rehearsal. Never point it at a store,
the source image root, or a shared directory.

For an already authorized **fresh** restore, append `--issue-original-audit` to
the `restore-held` command above. The default path has no extra query. Keep
`originalAuditSha256` from its successful response independently with the
approved source and manifest digests. A null or missing receipt cannot cover an
older copy. A digest never grants permission. Do not rerun a restore on that
target or generate receipts from suspect files.

Run the read-only check from `systems/enterprise-admin`.

```sh
node scripts/recovery/audit-originals.mjs "$PGBIN" "$FRESH_SOCKET" "$PORT" "$OWNER" \
  ph_restore_candidate "$NEW_PRIVATE_ORIGINAL_ROOT" "$FULL_BUILD_SHA" \
  "$TRUSTED_MANIFEST_SHA256" "$ORIGINAL_AUDIT_SHA256"
```

| Exit | Status | Interpretation |
|---|---|---|
| 0 | `MATCHED` | All READY bytes match. STAGED bytes omitted by #271 are expected. Keep the hold. |
| 1 | `REVIEW` | Check the counts for missing, altered, staged, temporary, unsafe, unknown and unreferenced objects in this copy. Retain all evidence for authorized review. |
| 2 | `INCOMPLETE` | Scope, inventory, file stability or resource checks failed. No partial counts. Preserve the copy and verify the independent receipts and isolation first. |

No result permits deletion, publication, repair or activation. See
[ADR-035](../../infrastructure/adr/adr_035_held_original_audit.md) for limits
and local incident labels. The script does not assess files excluded from the
original backup. For disposable synthetic coverage run
`node scripts/recovery/audit-originals-native.mjs "$PGBIN" "$(git rev-parse HEAD)"`.

### Operating policy officers

This is an explicit, owner-operated, offline appointment for **one existing active
member** of a single store. It does not create accounts, grant ordinary
operating permissions, unlock a restored database or activate a policy.
Do not turn the first-install read-only account into an operator implicitly.
Bind a separately verified staff account to the intended store and ordinary
roles first. No password, database connection or business data belongs in logs.
Use the installed PostgreSQL owner's existing, restricted local `psql` connection
to the intended normal database. Supply named `-v` variables to
`scripts/recovery/appoint-store-policy-officer.sql`:

| Variable | Required input |
| --- | --- |
| `tenant_id`, `store_id`, `actor_id` | Exact current UUIDs; this release supports the canonical single store only. |
| `operation_id` | One new UUID for the authorized change; retain it for checking an ambiguous result. |
| `expected_office`, `new_office` | Exact prior and desired values: `NONE`, `OWNER`, `SUPERVISOR`. To revoke, choose `NONE`. |
| `reason` | Nonempty reason tied to the actual appointment, not a password. |

The script rejects a runtime role, held/recovery database, stale expected office,
and a missing/revoked member. Office change and audit record commit together.
Replaying the same ID and same values is a no-op only while the desired office
is still current. Do not retry with a new ID after an ambiguous result.

In Admin, sign in **with password**, then open **門市營運政策**. Propose a version,
check the exact saved values and reason, then have an appointed owner explicitly
activate it. Defaults do not enable operations. Trial refund days (including
purchase date), late-refund handling and partial refunds are configurable.
The supported policy always keeps original tender, refunds independent of
inventory, the Taipei midnight boundary, reconciliation, quarantine and the
no-release gate. Revoke through the same screen; old records are retained.
Unknown or old sale snapshots are never upgraded by inference.
