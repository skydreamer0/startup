# Single-store RC installation (local operator, no deployment approval implied)

This is a **source-deployment kit**, not a prebuilt offline image or a complete
approved pharmacy release. The browser endpoint on the installation machine is
**http://127.0.0.1:18770** (Admin) and **http://127.0.0.1:18770/pos/** (POS).
Never publish the DB, bind to a LAN address, expose patient data, run the demo
seed, enable TEST_ONLY policies, or use just the development docker-compose.yml.

Requirements: a local, approved POSIX Docker Engine / Compose 2.24.4+ (Linux or
macOS Docker Desktop already configured), a canonical absolute path to its
local Unix socket, Node 22.12+, free disk space and an Internet connection for
the initial image/dependency build. Secrets are on disk as private files; protect
them with host encryption and an independent encrypted backup. Membership in
the local Docker operator group remains privileged. Windows-native installation,
physical printers/scanners and low-spec performance require independent testing.

1. Validate the supplied archive SHA-256 against an independent record, or
   verify the exact Git commit before building. Unpack the archive to one product
   directory. Open **systems/enterprise-admin**. Make a **separate** private 0700
   directory outside the checkout/build context; never share the key file.
2. Run `node scripts/recovery/local-release.mjs init /absolute/private/keys.json`
   **once**. It creates, without replacement, four unrelated random keys (DB
   owner, runtime, access JWT and refresh JWT). Never use the example env file.
3. Run `node scripts/recovery/local-release.mjs check /absolute/private/keys.json /absolute/docker.sock`.
   This normalizes and validates the actual full Compose model without starting
   an engine or echoing secrets. Private owner/runtime login separation, original
   volume and backend non-root UID 1000 are checked. No shell-provided provider
   tokens or business-policy bypasses are propagated by the wrapper.
4. On an authorized **unused local installation**, `start` with the same two
   arguments builds/starts the stack, applies guarded migrations/runtime grants,
   runs the existing reconciled inventory writer activation on an **empty**
   tenant set, and verifies backend readiness. A previously populated site
   without the V2 writer is rejected; existing volume names are never accepted
   for a new install. The app, images and database use named local volumes.
5. Follow [the single-store setup and recovery runbook](README.md) for the
   **existing** tenant and its explicit first stock location/anonymous POS
   identity. Tenant, first operator/role and authorized clinical/business
   policies still require independent onboarding. There is no default login;
   do **not** run demo seed. A healthy HTTP service is not an operable pharmacy
   until the expected authorization and workflows are verified.
6. Use `status` or `stop` with the same arguments. After an intentional stop,
   `resume` starts only the already-created, project-labelled five long-lived
   containers, in order. It never rebuilds images, recreates volumes, or reruns
   owner jobs. On failed health/start, stop and inspect locally; don't delete
   data, use `down -v`, or reuse an incomplete restore target. Containers have
   restart-unless-stopped, but hardware power loss/OS restart is not inferred.
7. **Update / rollback**: stop and drain writers; keep the old images, volume,
   keys and build; use the verified PostgreSQL + READY backup and **new held
   restore target** in the [runbook](README.md). This wrapper deliberately
   refuses implicit replacement/migration of an existing volume. End-to-end
   update/cutover to an existing operating shop, vault recovery, Compose-volume
   export, role re-provisioning and recovery-release approval remain separate
   gates. No real-store data or deployed services were used in these tests.

### Package and verify without deployment

From a Git checkout, `node scripts/recovery/package-local-release.mjs FULL_SHA /existing/artifact-dir`
emits exactly one `pharmacy-rc1-FULL_SHA.tar.gz` and prints its SHA-256 and size.
Its tree comes from tracked files of that commit, not the local working copy.
It will not replace an existing package. Build-host images from upstream tags
are **not** binaries pinned by this archive: offline/image reproducibility and
production install acceptance need their own image digests and clean-host run.

`node --test scripts/recovery/local-release-config.test.mjs` invokes the real
Docker Compose parser without an engine. Set `PHARMACY_TEST_COMPOSE` to a pinned
standalone Compose binary for this test only. `node scripts/recovery/clean-writer-native.mjs /pg/bin`
tests the boot-time V2/Recovery Hold decisions against an owned PostgreSQL 15
cluster after the actual migrations. No DB/network service is provisioned on
the operator host by either check.
