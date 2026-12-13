# backend Module Context

The POS membership, recommendation and reviewed-package readers use the
[domain entry points](../infrastructure/adr/adr_026_backend_domain_boundaries.md).
That decision also records the caller-owned posting transaction and the remaining
cross-module imports.

## Purpose

`backend` is the Express + Prisma API service for `enterprise-admin`. It owns authentication, tenant-aware domain APIs, persistence, and backend tests.

## Read this first for

- Backend route, controller, service, repository, middleware, or auth work.
- API behavior that affects `admin-ui` or `pos-ui`.
- Prisma-backed data model or persistence changes.
- Backend test failures.

### Reservation reads and delivery

The inventory and POS modules implement [ADR-030](../infrastructure/adr/adr_030_located_reservations.md).
The reservation queue, history, hold command, replay and reserved checkout
contracts live under `packages/contracts/src/v2/{reservations,reserved-checkout}.ts`.
Generate the backend copies with `scripts/architecture/generate-command-contract.mjs`
and their OpenAPI with `backend/scripts/checkout-openapi.ts`. The clients use the
same queue projection. Scope and availability remain server decisions. A
closed or ineligible hold stays visible for audit, release and acknowledgement.

## Directory map

| Path | Purpose |
| ---- | ------- |
| `src/server.ts` | API process entry point. |
| `src/config/` | Runtime configuration. |
| `src/lib/` | Shared backend utilities and infrastructure helpers, including route policy assembly and tenant persistence helpers. |
| `src/middleware/` | Express middleware, including auth / request safety concerns. |
| `src/modules/` | Domain modules such as auth, inventory, orders, POS, CRM, analytics, users, roles, and reports. |
| `src/types/` | Backend-local TypeScript types. |
| `src/__tests__/` | Backend integration or cross-module tests. |
| `prisma/schema.prisma` | Database schema source of truth. |
| `prisma/seed.ts` | Seed data for local/dev workflows. |

## Source-of-truth documents

| Need | Read |
| ---- | ---- |
| API contract | `../infrastructure/api/api_spec.md` |
| Database schema | `prisma/schema.prisma` |
| Architecture constraints | `../infrastructure/adr/` |
| Test strategy | `../infrastructure/standards/test_pyramid.md` |
| Agent route selection | `../../../docs/agents/navigation.md` from repo root |

## Common task routes

### Check receiving originals in an isolated held copy

Use the [offline audit](../scripts/recovery/README.md#held-original-audit) on an authorized,
quiescent #271 restore with its optional comparison receipt. [ADR-035](../infrastructure/adr/adr_035_held_original_audit.md)
defines the full READY and STAGED inventory, report limits and hold boundary.
Keep HTTP, original access policy, upload, OCR and posting unchanged.

### Change reviewed product/package mapping

Read ADR-024 and `../infrastructure/api/product-packages.md`, then
`src/modules/inventory/product-packages.*`. ProductPackage, its immutable
revisions and sealed literal identifiers are the single tenant mapping authority.
Product stockUnitLabel labels existing stock units without changing quantities;
once reviewed it is immutable. The migration includes deferred FK/trigger/index
constraints beyond Prisma DSL. Existing SKU lookup remains unchanged. Native
ownership guards, PG15 and current browser evidence are described in
`../infrastructure/verification/pos-manufacturer-barcode-contract/README.md`.

### Native checkout recovery

`src/modules/pos/checkout-intent.service.ts` coordinates native RC.2 reservations, saved original
receipts, explicit same-content identification and appointed supervisor reconciliation. It uses
a separate versioned kind in the existing CheckoutCommand ledger and the existing append-only
runtime AuditLog grant. Sale effects still use the original CheckoutCommand transaction. See
the [POS checkout API](../infrastructure/api/api_spec.md#原生-rc2-交易查回與對帳). From the backend,
`node --import tsx scripts/checkout-intent-native.mjs /absolute/path/to/postgres/bin` runs the
HTTP suite against a new private-socket PostgreSQL cluster with restricted runtime grants.

### Verify existing checkout recovery and refund boundaries

`scripts/pos-recovery-browser-fixture.ts` is test-only and requires the existing
exact-head owned SKU PostgreSQL service. It mounts the unchanged production app,
seeds only its recorded synthetic tenants, observes real command/refund results,
and requires HTTP drain before raw snapshots and FK-ordered cleanup. It creates
no API, permission, schema or financial policy. See
`../pos-ui/e2e/recovery-native/README.md` for the finite write allowlist, source
controls, native NOT_RUN boundary and subsequent database-removal requirement.

For the partial single-store scenario, run the owned general-order trace with
`--with-partial-day`. It checks the private receiving draft, two initial batch
receipts, the sale, command recovery, receipt costs and the refund request
boundary. See `../infrastructure/verification/general-order-trace/README.md`.

### Add or change a backend endpoint

1. Read `../infrastructure/api/api_spec.md`.
2. Open the nearest `src/modules/<domain>/` route/controller/service files.
3. Use `src/lib/admin-route-policy.ts` / `src/lib/route-policy.ts` for auth, plan, permission, and validation middleware assembly.
4. Open the nearest tests for that module.
5. Update API spec and context if the contract meaning changes.

### Read isolated financial and inventory analytics

`reports/{margin,sales-ranking,cashflow}.service.ts` and
`analytics/product-analytics.service.ts` require the existing actor tenant.
OrderItem is not auto-scoped: both its order and product relations must constrain
that tenant. Supplier raw SQL also constrains the joined supplier; every share,
median, count and sort stays inside the actor cohort. Foreign legacy relation
labels are unavailable, never copied into a reader result. Current-cost and cash
estimates remain estimates; this does not approve refund or historical-cost policy.
The five-reader real-API/owned-PG fixture, all migration constraints and fail-closed
cleanup are in `../infrastructure/verification/admin-readers-native/README.md`.

### Reconcile posted margin and capital

`reports/posted-margin.service.ts` reads the selected store with three live
grants and the same `lib/store-day-query.ts` as daily settlement. SQL computes
the whole selection and a stable page at one observation. `pendingUnpaidOrders`
counts pending stock issues separately from unresolved tender records. The same
day ledgers supply the public daily totals without exposing individual events.
The XLSX representation of this GET rechecks live grants and compares the scoped
page fingerprint before calling `reports/posted-margin-workbook.ts`. Export only
the selected page, full-store summary and daily totals from that read. Never
look up prices or combine multiple pages to build a file. The existing sale
writer inserts the allocation after recording its entries. Migration
`20261212020100_sale_cost_evidence` captures provable costs at that boundary.
Keep the field SQL-only and leave old or mixed layers unavailable. See
[ADR-031](../infrastructure/adr/adr_031_posted_margin_evidence.md) and the
[owned PG and browser fixture](../infrastructure/verification/posted-margin/README.md).

### Read split-payment totals

Daily settlement and shift report reconcile recorded tender rows against each
eligible order. Missing or inconsistent tender rows, status-only legacy refunds,
and unattributed refund shifts return 409 rather than an inferred cash balance.
The payout's own shift owns the refund, irrespective of the sale shift; the
report's payment breakdown and the legacy daily settlement amounts are net of
refunds, may be negative, and retain a nonnegative order count. Only CASH
changes physical drawer balance. The existing monthly cash-flow *estimate* keeps
gross all-tender sales on the sale business date (Taipei creation day for orders
without a saved date) and includes actual refund outflows of all methods on the
refund business date. Neither that estimate nor missing primary-method metadata
proves actual cash in a drawer. See `src/__tests__/refund-command.native.test.ts`
for synthetic real HTTP/PG coverage. See the
[earlier split-payment evidence](../infrastructure/verification/split-payment-totals/README.md)
for historical behavior, not the current fallback or an approved finance policy.

`src/kernel/money/amounts.ts` and `src/kernel/quantity/conversion.ts` provide
isolated exact calculation, remainder allocation, refund bounds and conversion
snapshots for #185. The caller supplies currency, units, conversion revisions
and allocation policy/precision. Rates are fractions in [0,1]. Allocation
rejects excess precision before distributing minor units and uses the supplied
line order to break equal remainders. Unit price multiplication performs no
rounding. The policy fixture is synthetic. Existing posting services continue
using their established calculation path until the policy and transaction
integration gates are met.

### Close shifts and confirm daily settlements

`shifts.service.ts` and `daily-settlements.service.ts` preserve the first completed
transition with tenant-scoped conditional updates. A request that initially reads
closed/confirmed still returns 400; one losing the write-time condition returns
409 without overwriting closing cash, notes or confirmation time. Other database
errors propagate without automatic retry. See the API contract's shift/settlement
transition section and `src/__tests__/settlement-transition.test.ts` (mocked
persistence, not native PostgreSQL concurrency acceptance). This does not change
refund arithmetic, date attribution, settlement amounts or accounting policy.

### Change process health or startup

1. `/health` is process-only liveness; `/ready` checks database connectivity and all packaged Prisma migration history. See `../infrastructure/verification/health-readiness/README.md` for the contract and deployment usage.
2. `src/lib/readiness.ts` performs read-only, bounded single-flight checks with a silent dedicated Prisma client. `src/server.ts` gates listening on readiness; `src/config/env.ts` retains required configuration validation. Errors expose fixed codes, never connection strings.
3. Do not treat nginx edge `/health` as backend readiness. Probes never apply migrations or change tenant data.

### Change sale stock deduction

1. Read ADR-013, `../infrastructure/adr/adr_014_sale_batch_posting.md` and active issues linked from `../ROADMAP.md`.
2. POS and general orders call `src/lib/inventory-posting.ts` with the same caller-owned transaction for aggregate product/batch debits, OUT movements and durable `SaleBatchAllocation` rows. `sale-stock.ts` is its internal product-debit helper.
3. Eligibility uses released stock and Asia/Taipei calendar dates from `batch-expiry.ts`; stock is unusable on its expiry day. Existing/unreviewed batches default to quarantine. Other writers still await common-authority cutover.
4. Use `src/__tests__/stock-contention.integration.test.ts` with real PostgreSQL for contention, FEFO, persistence and rollback evidence. Use unchanged `prisma/diagnostics/preflight-sales-stock.sql` for legacy balance discrepancies. The separate current-schema `prisma/diagnostics/preflight-inventory-provenance.sql` adds a read-only, single-snapshot report of physical projection versus all batch remainders and source-linked IN/OUT/allocation evidence. Matching quantities never establish an opening baseline or reconciled history. See `../infrastructure/verification/inventory-provenance/README.md` and guarded `inventory-provenance.integration.test.ts`; embedded PGlite SQL evidence is distinct from native PostgreSQL/service/concurrency acceptance. This partial boundary does not complete G1/G2/G4 or command dedupe.
   For successive observations of a single product on an isolated migration copy, use the [opening shadow comparison](../infrastructure/verification/inventory-provenance/README.md#compare-two-observations). It projects interval quantities from existing posting IDs and reports differences without posting.
5. POS `refundOrder` registers money-only refund status with a conditional transition; it must not receive stock or modify sale allocations. Read ADR-015 before changing refund/return semantics. Physical-return receipt remains separate pending work.
6. Excel product import is metadata-only and cannot set physical stock. Read ADR-016, `src/lib/product-import-preview.ts` and `src/__tests__/excel-import.integration.test.ts` before changing preview/confirm identity or normalization. Confirm requires a signed tenant/file/normalized-revision preview; bump parser version when semantics change.
7. Initial batch receipt uses `InventoryPostingService.receiveBatch` in the caller-owned transaction, product lock first, then lot + IN movement with receipt cost snapshot. Product/batch editors reject direct quantity writes; CSV creates at zero. Read ADR-017 and `inventory-receipt.integration.test.ts`. Batch RBAC uses the existing product permission catalogue. This does not implement physical returns, same-lot additional delivery, bins or reversal/rebuild.
8. POS command orchestration uses `src/modules/pos/checkout-command.service.ts` (ADR-018). The tenant/kind/commandId claim and immutable result share the existing posting transaction. Replay precedes current business checks; result lookup requires manage:pos and missing results stay UNKNOWN. Read `checkout-command.integration.test.ts`; exact money and full G1 remain pending. Confirmed transaction aborts alone receive up to three attempts with the same identity/hash and a fresh transaction (10/20ms waits). Prisma 6.19.3 ORM deadlocks require the exact server diagnostic described in `../infrastructure/verification/checkout-command/abort-retry/README.md`; generic unknown outcomes never retry automatically. The separate `checkout-abort-retry.yml` workflow composes the unchanged Actions-only order-sequence/command/rollback runner with seven native retry cases; it does not modify the shared CI workflow.
   `GET /pos/checkout-context` encodes its server-resolved tenant + current user with the shared v1 OpenAPI-derived decoder. See `../packages/contracts/src/v1/checkout-context.openapi.json`; after editing the fragment run `node scripts/architecture/generate-checkout-context.mjs --write` from repo root. A no-write CI check detects drift between the in-image producer and the POS consumer. This is one route, not the complete AR-02 API.
9. POS numbering uses `src/lib/business-day.ts` (Taipei midnight) and `src/modules/pos/order-number.ts` (ADR-019). FEFO retains fresh per-debit clock checks; new POS orders persist businessDate and increment a tenant/day counter in the command transaction. Old order dates/numbers are not rewritten. Read `prisma/diagnostics/preflight-order-numbers.sql` before an approved migration; `order-sequence.integration.test.ts` plus `scripts/order-sequence-ci.mjs` provide guarded exact-head synthetic acceptance in the independent `Order sequence PostgreSQL acceptance` CI job. It requires all nine sequence, 21 command, 38 stock and five mocked cases, additive upgrade/duplicate probes, zero remaining fixture rows and owned-DB removal; skipped tests are not acceptance. The integrated workflow retains context/backend/admin/POS, pagination, SKU, batch audit and sequence jobs. The sequence runner also applies both new migrations in order to a populated owned synthetic schema, compares every old row, checks counter initialization and append-only audit, and verifies schema removal. See `../infrastructure/verification/pharmacy-integration/README.md` for integration provenance and rollout gates. Exact-head results must be reviewed before release. See `../infrastructure/verification/order-sequence/README.md`.

### Reserve and deliver a single demand line (#191)

Use [ADR-030](../infrastructure/adr/adr_030_located_reservations.md) and the
[writer and reader inventory](../infrastructure/verification/stock-reservations/README.md).
`modules/inventory/reservations.service.ts` owns append-only revisions and scoped
recovery. Only `InventoryPostingService` changes occupancy. V3 goes through the same
checkout transaction as an ordinary sale, pinned to one balance. A worker may only
expire a due line through the same command. No timers run in Express. The old
`POST /orders` still debits on creation and must not simulate a reservation.

The [posting guard](../infrastructure/verification/stock-reservations/posting-location.md)
locks the actual store and bin on insertion. An older writer can still show a stale
quantity. Retain the database guard and reconcile the original command before retrying.
Historical entries and the gross v1 reconciliation fields keep their existing meaning.

### Change batch fields or initial release

Read ADR-020 and `../infrastructure/api/batch_field_audit.md`, then
`src/modules/product-batches/` and its nearest tests. RELEASED receipt requires
independent release permission, trusted active tenant actor and reason; receipt/IN/
initial audit share one transaction. Ordinary nonreleased receipts keep their policy.
Expiry correction rechecks the current Taipei date after the product lock.
The sole ProductBatchChange schema/migration/tenant registry and append-only
protections are supplied by ADR-021. Do not invent a second model or treat
#47 / PR #77 numbering as this dependency. Native evidence and remaining gates
are tracked in `../infrastructure/verification/product-batch-change-integration.md`.

### Change persistence or model meaning

1. Read `prisma/schema.prisma`.
2. Open affected module services/repositories.
3. Use `src/lib/tenant-persistence.ts` for tenant-scoped `where` / `data` injection before adding hand-written `tenantId` filters.
4. Check seed/migration impact.
5. Update context if model meaning, tenant boundaries, or source-of-truth assumptions change.

Product's optional englishName, strength, dosageForm, genericName, nhiCode and licenseNumber are reviewed medicine identity metadata for an internal item label. The actual storage location is selected at print time and is not a Product field or stock posting field. These fields do not identify a stock lot, prove a manufacturer barcode match, or authorize dispensing. Existing rows remain null until reviewed. See ADR-023 and the inventory product contract in `../infrastructure/api/api_spec.md`.

### Register a trusted inventory reader

`src/composition/module-registry.ts` mounts separate read-only descriptors for the
[expiry assistant](../infrastructure/adr/adr_033_inventory_extension_slot.md) and
[replenishment preview](../infrastructure/adr/adr_036_replenishment_preview.md).
The preview accepts no query fields or target settings. Both readers default off.
`src/platform/extensions/manifest.ts` checks each installation and its dependencies.
Keep settings local, run the existing authentication and product permission
guards, and preserve the inventory overview as the only stock query.

### Change product-list pagination

1. Read API spec §3.6 and `src/modules/inventory/inventory.service.ts`.
2. Low-stock filtering compares Product stockQuantity to its safetyStock through the tenant-scoped Prisma delegate before paging. Count and rows use the same predicate; order is name then unique ID.
3. Mocked service coverage is `src/modules/inventory/__tests__/products-pagination.test.ts`; real PostgreSQL/tenant coverage is `src/__tests__/products-pagination.integration.test.ts` with explicit guarded PRODUCT_PAGINATION_DATABASE_URL opt-in. Bounded #50B1 evidence and reproduction are in `../infrastructure/verification/products-low-stock-pagination/README.md`. The wire payload stays total/page/limit/data; UI pagination, invalid-parameter policy and cross-update snapshots are separate work.
4. The ordinary CI workflow's separate `Product pagination PostgreSQL acceptance` job runs the unchanged 6 mocked and 8 native cases on its exact source head. `scripts/products-pagination-ci.mjs` verifies the disposable Actions service's loopback-only binding and empty DB before migration, and requires per-case results plus owned-DB cleanup. Historical 8 skipped results are not native acceptance; this does not replace the original four jobs or release gates.

### Verify exact POS SKU lookup

The ordinary CI job `Exact SKU PostgreSQL and current POS browser acceptance` uses
`scripts/pos-product-lookup-ci.mjs` to run the unchanged five native cases in
`src/__tests__/pos-product-lookup.integration.test.ts` against an owned disposable
Actions PostgreSQL service. See `../infrastructure/verification/pos-product-lookup-ci/README.md`
for exact-head provenance, safety controls, cleanup evidence and distinct browser scope.
This is SKU-only; Product has no barcode field. It does not replace the original five jobs.
The same owned service separately validates category reads through real JWT, tenant,
auth/RBAC and PostgreSQL using `src/__tests__/pos-categories.integration.test.ts`.
The original SKU cases remain unchanged. The same runner then executes the separate
20-case `inventory-provenance.integration.test.ts` against that owned service only,
with explicit opt-in plus matching source/run/container/network ownership proof.
The exact SQL/test hashes, per-suite zero-row checks, zero skips and final owned-DB
removal are required; local embedded SQL results do not establish native acceptance.
See `../infrastructure/verification/inventory-provenance/README.md`. See
`../infrastructure/verification/pos-categories/README.md` for the bounded nine-case
contract, separate opt-in and remaining browser/device gates.

The separate `scripts/stock-browser-fixture.ts` runs after category cleanup against
the same owned SKU service. It mounts the unchanged app, permits one synthetic
checkout and one refund per fixture tenant and injects product-read 500s outside
production handlers. PostgreSQL snapshots verify sale deduction and unchanged
physical stock/payment/movement/allocation/command state after refund and retries.
See `../infrastructure/verification/pos-confirmed-stock/README.md`.

### Debug a backend test failure

1. Read the failing test file.
2. Open only the module files referenced by the failing test.
3. Use broader module inspection only after the local failure path is understood.
4. Real HTTP restart/lost-response acceptance lives in `../pos-ui/e2e/checkout-http-recovery.spec.ts` with an owned-process harness and `src/__tests__/helpers/checkout-http-fixture.ts`. It requires explicit isolated loopback test databases; reproduction/evidence is in `../infrastructure/verification/checkout-command/http-restart/README.md`. The fixture is excluded from the API build.
5. Argon2 upgrade acceptance uses `scripts/argon2-compat/README.md` and `.github/workflows/argon2-compat.yml` from repo root. Keep the 9 synthetic-service checks and 2 mutation controls separate from `verify-http.cjs`, which verifies the compiled final Node22/Alpine app over HTTP with real PostgreSQL/JWT, checkout and money-only refunds. The latter permits only its named empty disposable Actions service DB, explicit guarded migrations and synthetic fixtures; never supply a production URL or use the image's default migration-starting command. New-head evidence and the ordinary four-job CI are both required.

## Commands

Two additional opt-in real-login/API/owned-PG journeys cover receiving CAS
continuation and initial receipts through FEFO sale, money-only refund and
general-order debit. `scripts/pharmacy-gap-native.py` requires exact archived
source, an empty owned DB and a successful standalone probe/cleanup; default
`npm test` skips its two cases without using ambient DB configuration. See
`../infrastructure/verification/pharmacy-gap-native/README.md` for reproduction,
source-pinned evidence and the still-unrun browser/physical gates. This manual
runner does not change existing CI jobs or acceptance gates.

Additional actor/tenant HTTP isolation and native shift-close/settlement-confirm
contention are covered by the separate opt-in `scripts/pharmacy-extra-native.py`
candidate and `pharmacy-extra.native.test.ts`. It retains the original runner
ownership/cleanup guards and requires exact-head evidence and independent review;
see `../infrastructure/verification/pharmacy-extra-native/README.md`. No-opt-in
skips and source checks are not native PASS. Browser/device gates stay separate.

The joined FEFO checkout/batch-detail acceptance has an exact-head Docker runner:
`scripts/inventory-fefo-trace-native.mjs`, also invoked by the dedicated
`inventory-fefo-trace.yml` workflow. It archives clean committed source, creates
an isolated empty PG15 database, requires zero skips and both Prisma teardown
markers, and verifies owned database/container/network cleanup. See
`../infrastructure/verification/inventory-fefo-trace-acceptance/README.md`.

Run from `systems/enterprise-admin/backend/`:

Install with npm 11.21.0 and `npm ci` using this directory's package-lock.json;
the backend is excluded from the frontend pnpm workspace. Node.js 22 is used by
CI and Docker. See `../infrastructure/standards/dependency_management.md`.

```bash
npm run test
npm run lint
npm run build
npm run db:generate
```

## Do not assume

- Do not infer feature completion from source code; read `../ROADMAP.md` for progress.
- Do not change tenant-sensitive behavior without checking auth / tenant constraints.
- Do not change schema meaning without checking `prisma/schema.prisma`, affected services, and context freshness.

## Batch audit shared persistence

`prisma/schema.prisma` owns the sole `ProductBatchChange` model; additive migration
`20261009120000_product_batch_changes` implements composite tenant/product/batch/actor
keys, exact operation/snapshot checks and UPDATE/DELETE/TRUNCATE protection. Read
ADR-020 and ADR-021 before changing audit semantics. This model is registered in
`src/lib/tenant-scoped-models.ts`; it has no update/delete API. INITIAL_RELEASE uses
`{exists:false}` before and a full released snapshot after in the receipt transaction.
`BatchAuditService` continues product-lock-first correction and post-wait Taipei date
checks. The dedicated ordinary-CI PG15 job runs the original 15 native cases, six
`batch-change-schema.integration.test.ts` contract cases, then both
`inventory-metadata-invariance.integration.test.ts` cases on the exact source head.
The metadata cases exercise existing-SKU CSV skip and product name/cost updates
after real receipt/sale/audit fixtures. All 23 named cases must pass with zero
skips; the runner records each report, source hashes and retained fixture counts,
then drops only its preflight-proven empty owned synthetic DB.
Append-only fixture rows remain until that DROP. Handoff and result provenance live
in `../infrastructure/verification/product-batch-change-integration.md`. UI receipt
reason/browser, store roles and independent review remain separate gates.


## Synthetic Admin auth acceptance

The existing exact-head package native runner also invokes
`scripts/admin-auth-native.mjs` after reader acceptance. It uses the production
email/password/Argon2/JWT/RBAC endpoints with owned fixture identities, one complete
auth lifecycle and three independent cold form entries. No auth-service policy,
tenant selector, JWT setting or migration changes. Fixture setup refuses an
existing default tenant before acquiring cleanup ownership. Only exact owned
LOGIN/LOGOUT audit additions and allowed login bookkeeping fields may change;
all31 other raw tables stay equal, credentials/hashes remain memory-only, and
cleanup is bounded to absent-before IDs. The fixture, transport and failure-path
controls are separate from real API/PG/browser acceptance. See
`../infrastructure/verification/admin-auth-handover/README.md`.


### Existing POS employee-code entry acceptance (Issues #31 / #49 / #37)

`pos-ui/e2e/staff-entry-native/README.md` documents the bounded owned-PostgreSQL
journey for the unchanged employee-code login endpoint and subsequent GET-only
POS entry. It seeds only disposable active/suspended users, the existing
`manage:pos` role relation and default tenant, proves every raw table unchanged,
and cleans exact fixture IDs after HTTP drain. Real response tokens stay private;
no PIN, credential policy, tenant-selection feature, deployment or device change.
The POS login component names its input, owns and aborts pending requests, rejects
stale/unmounted publication, and accepts only an explicit successful response
with a non-empty string token. Native evidence is required before claiming the
three viewport journeys passed; local controls do not substitute for Chrome/PG.

### Read-only POS layout/cancellation fixture

`scripts/pos-layout-browser-fixture.ts` uses the existing exact-owned synthetic
Node22/PG15/loopback service. It extends the reviewed staff-entry seed to twelve
products/released batches, allows exactly one real active-user login per context
plus the seven existing GET paths, and rejects all financial writes. Actual HTTP
must drain before the 33-table before/after comparison and exact fixture cleanup.
All setup prefixes retain ownership-scoped deletion; the original SKU cleanup
still proves zero rows and owned DB absence. Native evidence remains required;
local adapter and PGlite controls do not certify real PostgreSQL/Prisma/browser
behavior. See `pos-ui/e2e/layout-native/README.md`.

Checkout service errors and shared decimal components are specified in
`../packages/contracts/src/v2/command.openapi.json`. Regenerate the image-local
copies with `node scripts/architecture/generate-command-contract.mjs --write`.
`src/platform/commands/command-executor.ts` owns the bounded transaction attempt
loop; the POS adapter owns validation, authorization context, hashing, claim,
snapshot and the Prisma error allowlist.

The checkout write and recovery OpenAPI is generated by running
`node --import tsx scripts/checkout-openapi.ts --write` inside backend/. The
POS checks the legacy envelope and receipt before releasing its frozen intent.

Product CSV and Excel imports share inventory’s `importProductMetadata` contract. The import accepts only catalog columns, creates products with zero stock and leaves existing quantities untouched. CSV skips known SKUs; Excel updates their metadata after preview verification.


### Preview a split receipt or audit stock writers

For #187/#189, `src/modules/inventory/domain/receipt-preview.ts` models a single
resolved lot and bin. The adjacent `return-preview.ts` plans a physical return and
a balanced release after inspection. Both previews are side-effect free. Sale posting and the
reconciliation query share `eligibleSaleBatch`; runtime quantity changes still
go through `InventoryPostingService`. The [writer inventory and source decisions](../infrastructure/plans/architecture-v2/receipt-preview.md)
identify the remaining transaction and migration gates.

### Store identity and posting facts

A tenant owns the catalog. The primary store has its tenant's ID and code PRIMARY. This
explicit mapping preserves each single-store V1 workspace. Locations, terminals and staff
memberships use composite store and tenant keys. Migrations retain legacy lot balances
with a null location (LEGACY_UNASSIGNED) and their observed disposition; a missing bin,
source receipt, cost or package conversion stays unknown. The per-lot observation does
not reconstruct earlier movements. New receipt, stock-entry, return, refund and close
facts use the shared store keys. The SQL migrations enforce compound references across
existing Prisma nested-create interfaces and protect immutable posting records.

### 逐筆營業日對帳（#192）

`modules/daily-settlements/store-day-ledger.ts` 按已驗證的 tenant/store 與 Asia/Taipei 營業日讀取原付款與實際退款。既有退款標記缺少來源或付款無法對平時列入未解決，淨現金顯示未知。隔離 TEST_ONLY 模式可用所見資料的 SHA-256 指紋確認保存不可變日結快照，重送同一快照可查回。後續事實變動透過 changedAfterClose 顯示。逐筆對帳不包含期初現金、供應商付款或完整會計總帳。

### Recover a checkout or post a partial refund

The v1 POS adapter owns the original ordered payload hash and legacy receipt projection.
Both versions claim the unique tenant/kind/command key before posting in the caller's
transaction. Scoped v2 commands additionally bind the store, actor, versions and
expected revision. See `src/platform/commands/unit-of-work.ts` for the transaction
and replay API and `src/application/refund/` for the refund adapter.
The explicit TEST_ONLY financial profile stores the checkout policy and each line's
allocated net amount. Profiled sales require a single original tender. A split tender
receives 422 before posting. Legacy split receipts remain recoverable. Refunds reference those frozen amounts and original local
payment records. Run `scripts/refund-command-native.sh` to exercise Express and an
isolated PostgreSQL instance with a restricted runtime role, replay, concurrent
requests and rollback at command completion. The v1 Chrome upgrade runner in
`../pos-ui/e2e/` also checks the migration's cutover opening separately from sale OUT.

### Authenticated store access and writer cutover

Protected routes resolve the signed user, current tenant, primary-store membership, plan
and active role grants. JWT claims can narrow the resulting permissions. Only login,
refresh, employee-code login and the signed default-workspace LINE webhook use bootstrap
selectors. New services and workers use `withScopedTransaction` and `requireCapability`
from `src/platform/access`. PostgreSQL settings are transaction-local, including single
Prisma operations and caller-owned interactive/batch transactions. Locations are listed
at `GET /api/v1/admin/organization/stock-locations`. V1 enables the primary store only.

The container starts the HTTP server under a restricted login. Apply migrations as
their owner and then run `prisma/roles/runtime-grants.sql` with the provisioned runtime
role. Local Compose separates these jobs. The HTTP server checks its production login
before listening. New facts and existing store-scoped transaction tables have RLS.
Organization provisioning happens when tenants/users are inserted. The public bootstrap
and existing tenant catalog use application predicates. The role permission replacement
and redacted audit record commit atomically. For authenticated permission denials
on `PUT /roles/:id/permissions`, the server records `ROLE_PERMISSIONS_DENIED`
at entry, at the first database check, or after waiting for the role lock.
Only the authenticated editor, store, tenant and fixed operation and stage are
recorded. A refusal cannot stage changes to the role. Invalid input, a missing
target and a version conflict keep their existing responses. A recovery hold
or failed audit write cannot be acknowledged as a recorded denial.

For the inventory cutover, quiesce V1 writers, apply the migrations and install the
new writer release together. Run `prisma/roles/activate-inventory-ledger.sql` as
the maintenance owner with full visibility of the forced-RLS tables after verifying the opening. A role subject to a row policy aborts the check. It locks the tables, checks per-bin ledger
entries against balances, balances against lot and product quantities, and rejects
untracked V1 movement after the baseline. Resolve differences using retained source
records and a reviewed reconciliation before activation. Once activated, each stock
transaction must call `markLedgerWriter(tx)`. To roll back use the pre-cutover backup
and matching application version during the quiesced window. A prior binary cannot
safely resume after V2 business facts have been committed.

Reference for RLS, role privileges and transaction-local settings is the PostgreSQL
15.20 manual source at [REL_15_20](https://github.com/postgres/postgres/tree/6a84c5137e820f46f0123276f546eec5b9a56e70/doc/src/sgml).
The source carries the [PostgreSQL License](https://github.com/postgres/postgres/blob/6a84c5137e820f46f0123276f546eec5b9a56e70/COPYRIGHT).
The implementation uses the existing PostgreSQL and Prisma dependencies and copies no upstream code.

The local Compose grants step synchronizes its dedicated runtime password after checking the role. The provisioning triggers resolve names in the installed application schema.

### Inspect v1 history before the primary-store upgrade (#183)

On an **isolated v1 copy**, before `20261203010000_store_identity`, run
`prisma/diagnostics/preflight-store-upgrade.sql` in a read-only transaction with
visibility of all synthetic tenants. It reports each primary-store mapping,
tenant-only role binding, and historical audit with unknown store. A `BLOCKED`
row gives its original key and the failing relationship, and omits the target
store. Retain the source and resolve the ambiguity from independent evidence
before upgrading the copy. The report assumes the v1 foreign keys are intact.
Use the existing inventory provenance diagnostic separately for quantity and
cost evidence. A store mapping never supplies a historical bin or acquisition cost.

Run `bash scripts/store-upgrade-preflight.test.sh` with a locally available
`postgres:15` image to exercise valid and ambiguous synthetic v1 copies,
including a failed migration with rollback and an unchanged saved receipt.



### Read the stock operations workspace

`GET /inventory/operations/workspace` selects public fields under the live
membership and token ceiling inside one scoped repeatable-read transaction.
See [wire and access rules](../infrastructure/api/api_spec.md#庫存過帳工作區讀取)
and [native checks](../infrastructure/verification/stock-workspace/README.md).
Edit `../packages/contracts/src/v2/stock-workspace.ts` and run
`node scripts/architecture/generate-stock-workspace.mjs --write` from the repository
root. Keep the original reader and the independent compatibility floor frozen.
Use the existing overview or ledger replay for cross-window checks.

### Reconcile posted stock for one product (#187)

The authenticated inventory route `GET /inventory/operations/ledger-replay/:productId`
requires live `read:products` access. Its scoped PostgreSQL query compares immutable
entry deltas with materialized quantities for each location, batch and disposition,
including unknown locations, and returns the difference in base units. Read it
alongside the existing current-quantity and v1 provenance diagnostics. Rebuilding
these physical totals does not establish the cost of a historical unit.

`src/__tests__/stock-posting-native.test.ts` exercises the operations routes, split
cost layers, separate refund and physical return, and replay through Express and
PostgreSQL. Use its opt-in synthetic fixture. The receipt, contention, numbering
and command regression suites create and drop their own synthetic databases so
posted history remains immutable during cleanup.


A v1 batch status edit before writer cutover keeps its audited status history and
updates the unknown-bin projection without appending a movement. A projection
that differs from its opening and posted entries blocks cutover until reconciled.
After generation 2, the same edit records paired disposition entries in the
caller's transaction. Identified bins keep their own inspection dispositions.

The role permission catalog includes `register:refund` and `release:product_batches` after seed or runtime provisioning. Role administrators must assign these capabilities explicitly.

### Wave 2 A follow-up: posting a reviewed pack and preserving V1 evidence

Under a restricted runtime login, an authenticated HTTP command calls
`withScopedTransaction(scope, ...)` then `requireCapability(tx, scope, permission)`.
The latter rechecks live membership/roles AND the permission ceiling from
the authenticated HTTP context; it may not regain a permission intentionally
absent from that token. Server-started workers without an HTTP context still
require a trusted server scope and the same live membership and capability check.

Within that transaction, the local checkout/receiving owner may call
`catalog.resolvePackagePostingSnapshot(tx, scope, {productId, packageRevisionId, packageCount})`
with an explicit revision and a positive, whole number of **packages** (not
already-converted stock units). Persist the returned revision, package count,
units-per-pack, stock-unit label and quantity in that same transaction. This
adapter uses the existing exact-decimal kernel and PostgreSQL row locks.
Validity is checked against one database instant **after** both source locks are acquired. It
does not change inventory, make a v1 receipt versioned, or backfill unknown
historic units. The dedicated package-checkout endpoint selects this adapter in the sale transaction.
The original v1 checkout wire format stays frozen.
No new database, table, role, policy or second inventory authority is required.

The existing disposable `npx tsx scripts/store-scope-native.ts` test now
also migrates a V1 payment, order line, command/receipt and an existing pack
review. It verifies their original-field digest and leading-zero identifier;
checks the legacy line retains unknown packaging; and exercises the real
authentication middleware, transaction guard and package snapshot on the
restricted runtime role. Use only the test runner's isolated PostgreSQL;
never point this test at an existing store database.

**Upstream decision:** retain the installed Prisma/PostgreSQL stack; implement
these narrow pharmacy predicates locally without copying source. No license
change or dependency addition. Source comparison at pinned revisions:

| Project and source | License / fit | Decision for this delta |
|---|---|---|
| [Odoo stock_location.py](https://github.com/odoo/odoo/blob/d2b667470886d1e1d3e33d8a7e146951feda49e2/addons/stock/models/stock_location.py), [addon manifest](https://github.com/odoo/odoo/blob/d2b667470886d1e1d3e33d8a7e146951feda49e2/addons/stock/__manifest__.py) | LGPL-3 in addon manifest; company and archive safeguards depend on its Python ORM | Design reference only; does not validate a Prisma transaction's HTTP permission ceiling or our packaging revision. |
| [Medusa stock-location.ts](https://github.com/medusajs/medusa/blob/6791517b41d3c8e1d39c6abd7763482a03f3a48d/packages/modules/stock-location/src/models/stock-location.ts), [license](https://github.com/medusajs/medusa/blob/6791517b41d3c8e1d39c6abd7763482a03f3a48d/LICENSE) | MIT for this non-enterprise model. Source defines a location/address in Medusa's own model DSL, not membership checks or reviewed package revisions | Compared, not adopted: no equivalent function to exercise on our sale-revision fixture; importing the module would add its model layer. No benchmark of unimplemented alternatives claimed. Local L3 owns the separate reservation prototype. |
| [OpenBoxes InventoryItem.groovy](https://github.com/openboxes/openboxes/blob/565c6786e50114dba1dbb25912b661469147707f/grails-app/domain/org/pih/warehouse/inventory/InventoryItem.groovy), [license](https://github.com/openboxes/openboxes/blob/565c6786e50114dba1dbb25912b661469147707f/LICENSE.md) | EPL-1.0 file header; its Groovy/Grails inventory item identifies a product lot | Compared, not adopted: a lot is not a reviewed package or authenticated store membership. |

Only synthetic records are used. Production cutover, rollback from a real
backup, and operational decisions D01–D09 are not accepted by this change.

Receipt approvals with a selected package use the catalog resolver in the approval and delivery transactions. Supply the revision, pack count and delivered base-unit quantity. The recorded conversion remains on the immutable approval across catalog changes. The restricted-runtime regression and separate owner control are in `scripts/receipt-source-native.sh`. Per-store replay serves tenants whose historical product total includes multiple stores.

## Receipt-posted outbox / AR-13 (first local consumer)

`src/modules/inventory/operations.service.ts:postDelivery` appends a typed
`receipt.posted.v1` record in the existing stock/command transaction. Its
immutable receipt ID is also its event/aggregate ID (one version per posted
receipt). The command ID is its correlation and causation key. No images, notes,
personal or financial payloads are copied. There is no historical backfill.

A separately started scoped worker, `node dist/worker.js`, needs
`DATABASE_URL` for the restricted runtime and explicit `PHARMACY_WORKER_TENANT`,
`PHARMACY_WORKER_STORE` and `PHARMACY_WORKER_ACTOR` for an active member with
`read:reports`. The API never starts it. Migrate first, apply the existing
runtime grants, then start the matching application. No new service/queue client
or deployment is required by this change. SIGTERM/SIGINT stops acquisition;
incomplete claims expire. A worker that loses its report permission exits without
acknowledging outstanding work. Table `receipt_posted_index` is the local
idempotent report projection: one row per receipt, not a second stock/finance
ledger. `receipt_posted_events.state = 'DEAD'` records exhaustion after five
claims; do not delete or replay it as a business command.

The consumer accepts the original `receipt.posted.v1` event backed by a
succeeded scoped `RECEIPT_DELIVERY` v2 command. It checks the canonical
payload, approval, exact result and historical posting against that delivery.
Full rejection requires no receipt movement for the source. Acceptance
requires one matching movement, one entry per nonzero disposition (pending
is included in quarantine) and one original cost layer. The check uses the
recorded stock location, lot ID and approved lot number, quantities and unit
cost after acquiring the source command lock. It never compares to the
current lot expiry, price, balance, purchase
line revision or the original actor's current grants. A later delivery on
the same line can finish first. Missing or unknown versions leave the lease
to expire under the same five-attempt policy. No original or user content
is included in diagnostics. An expired claim cannot complete after a wait.

Use `node scripts/receipt-outbox-native.mjs --index-order` with the same
isolated setup below to exercise a killed publisher, out-of-order delivery,
two consumers, the actual worker CLI, revoked grants during waits, unsupported
command evidence and a healthy sibling alongside exhausted work. Its separate
synthetic tenant exercises an extra receipt during a lock wait, full rejection,
mixed disposition, a later price change and incomplete restored facts. Run
`--local-jobs` separately for the OCR and print guards.

Run `node scripts/receipt-outbox-native.mjs` from backend with `PG_BINDIR` for
native PostgreSQL 15 and optional `PSQL`. It creates a password-protected fresh
loopback database, applies all migrations + runtime grants and uses synthetic
receipts and an explicitly restricted role. It never targets an existing DB.
Tests include rollback, replay, duplicate claim, process death, renewal, revoked
membership, stale owners, bounded attempts, isolation, worker execution and stop.

The original worker does not implement operator-authorized redrive, generic
queues, external delivery, report UI, or hardware. External success followed by
a lost acknowledgement must be held for reconciliation, never retried under this
local-effect-only protocol.

### Internal recovery of an exhausted receipt index (#193 AC03)

[ADR-034](../infrastructure/adr/adr_034_receipt_index_recovery.md) documents
`src/platform/jobs/receipt-index-recovery.ts`. A password-authenticated primary
store operator needs both `read:reports` and `manage:reports` at request time and
in the live database. The seed does not supply the second grant. This candidate
introduces no route, permission, role, migration, or automatic recovery.

Inspect a known delivery ID, explicitly confirm the source command, fence and
reviewed reason, then submit one local index command. Keep its identity and
payload for lookup. The event remains `DEAD` at fence 5. A successful projection,
its audit entry and the scoped command result commit together. Missing evidence
requires manual investigation. Leave all held databases untouched until the
existing recovery process permits access.

`INDEX_PRESENT` also requires matching contents of the single recovery
receipt and audit entry. Inspection, lookup, replay and a new key all use the
same checks. An uncommitted first submission is still `UNKNOWN` to lookup.
The operator path never resets an exhausted event or sends an external job.

With an isolated native PG15 toolchain, set `PG_BINDIR` and run
`node scripts/receipt-index-recovery-native.mjs` from backend. Run the original
Outbox fixture separately. See [verification and boundaries](../infrastructure/verification/receipt-index-recovery/README.md).

### Scoped local jobs candidate (#193, #194, #195, #198)

[ADR-032](../infrastructure/adr/adr_032_scoped_receipt_jobs.md) covers the separate serial OCR process and the internal print handoff. The default queue remains `receipt-index`. Both workers recheck recovery state and live grants after waiting for locks. The print handoff is internal only. No HTTP endpoint, pairing or device driver exists.

In an isolated macOS development environment, the API and the separate OCR worker both need `PHARMACY_RECEIPT_OCR=1` and the same private `PHARMACY_RECEIPT_ORIGINAL_ROOT`. The worker uses its explicit tenant, store and actor above with `read:products` and `read:receipt_originals`, a restricted runtime and `PHARMACY_WORKER_QUEUE=receipt-ocr`. Set `PHARMACY_OCR_ENGINE` to the canonical absolute path of a trusted, locally compiled [VisionOCR](../../../scripts/ocr-evaluation/vision/README.md) and `PHARMACY_OCR_ENGINE_SHA256` to its lowercase SHA-256. The pinned parser must be present at its repository location. The worker refuses missing or mismatched tools. Neither uploading nor opening the review queues work. The pilot is disabled by default.

For isolated verification, use Node 22, `PG_BINDIR` as above and `node scripts/receipt-outbox-native.mjs --local-jobs`. This creates private synthetic originals, serves Express on loopback and uses a synthetic recognizer. For the optional Admin proof, first build this same revision of Admin. Set `AR13_CHROME` to a local Chrome binary and optionally `AR13_BROWSER_EVIDENCE` to a private screenshot directory. Keep the original Outbox suite as a separate run. No physical print or engine benchmark is part of either check.

## Single-store RC.1 operating policy

The operator uses Admin **門市營運政策** (`/store-policy`) for versioned proposals.
The backend accepts `GET/POST /api/v1/admin/organization/operating-policy` only
with a password-authenticated, currently appointed store officer. Only a store
owner can activate or revoke. A barcode session or a broad role is not a policy
appointment. See [operator handoff](../scripts/recovery/README.md#operating-policy-officers).
The persisted activation and original sale snapshots, not defaults, determine
which formal operations are available. Test profiles are not production evidence.

Formal day close requires completed, counted shifts. The same payment rows and
refund-payout shift facts used in the till report determine each drawer's
expected cash. Rejected counts leave the shift open; a day-close fingerprint is
not a substitute for a physical count. Opening a new shift on an already
closed business day is refused.

For a sale from a different day or shift, use the POS order window and enter the
entire number printed on the receipt (`POS-YYYYMMDD-NNNNN`). The read-only
`GET /api/v1/admin/pos/refund-original?orderNumber=...` returns one current-store
sale only to a password-authenticated officer with live refund authority; it
returns no customer or employee details and does not create a refund. Confirmation
and the original-sale policy snapshot still apply in the existing refund form.

On a formally enrolled store, an appointed supervisor may open a drawer for
another active operator of that store. The restricted database role can ask
only about this single target, not list other people's memberships. Suspending
the operator or revoking the supervisor blocks further assignments.

### Inventory catalog search

`GET /inventory/products` accepts an optional bounded literal SKU/name substring search. It composes with low-stock filtering before count and pagination under the existing tenant-scoped product read permission. See the API specification for exact behavior.
