# Isolated recovery preflight (#200, #201)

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

Store restore remains blocked on the actual #194 asset reference model,
maintenance/fencing authority, an independently authenticated expected backup
manifest and schema provenance, runtime hold wiring before business writes and
outbox dispatch, and approved operational policies. Do not copy live PostgreSQL
data files, use this test's synthetic roles for a store, or substitute test
artifacts for an operational backup.

PostgreSQL references: [pg_dump](https://www.postgresql.org/docs/15/app-pgdump.html),
[pg_restore](https://www.postgresql.org/docs/15/app-pgrestore.html).
