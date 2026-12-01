# Source, writer and test inventory

The historical command and route subject is master `671fedf7f2b2f39ecaf4f63210f439861b6bf8ff`, tree `6393c2a88d23fae7e39d02f25c2b065688ae7e94`. The [Phase 1 product delta](phase1-source-delta.json) records the integrated master, each intervening product change, owner and tests. The [source inventory](source-inventory.json) retains the historical 120 router entries and 2 app entries, 33 models, and 96 candidate source sites. Its `currentFilesSubject`, 138 file signatures and 20 CLI entries describe the integrated checkout. Entries changed since the historical subject retain their earlier SHA-256. The new shadow CLI writes exclusive local observations from a read-only transaction. The reconciliation filter adds a read-only SQL query. `verify-plan --check-source` verifies currently mounted routes, models, runtime inputs and CLI declarations.

The #208 Python runner is an opt-in synthetic HTTP/PostgreSQL test entry. Its
source, test suite and TypeScript configuration are fingerprinted. Its two cases
cover private draft isolation and concurrent shift close / settlement confirmation.
The module references identify the owning code and the producer’s named cases.
Execution evidence stays with each run’s exact source and cleanup receipt.

## Bounded seed/startup supplement

The [seed/migration effects map](seed-migration-effects.json) and
[mechanical inventory](seed-migration-inventory.json) add explicit command →
source → model/effect → domain/AR check → test/gap mappings at the product source above. All 25 seed call sites, one nested
OrderItem create and 16 packaged migrations are represented. The migration supplement fingerprints its SQL files separately.
The dated verification directories retain the original source, findings and results.

Use `node scripts/architecture/verify-seed-migrations.mjs` and
`node --test scripts/architecture/seed-migrations.test.mjs` from the repository
root. This checks the reviewed source subset, not every writer or arbitrary
TypeScript/SQL semantics. Source associations with 14 test/harness files do not
mean those tests ran. See the [scope and limitations](README.md#seed-and-startup-migration-supplement-2026-11-09)
and [bounded receipt](../../verification/architecture-v2/ar00-seed-migrations-20261109/README.md).
Full AC01, application/DB/device acceptance and operational activation remain
NOT_RUN/BLOCKED; no existing requirement or acceptance checkbox is removed.

## Mounted route groups and effects

All paths have `/api/v1/admin` prefix. Mounted means code is reachable under its
middleware/configuration, **not** that it is deployed, authorized for this run or
operationally enabled. Permission selectors and middleware text are preserved
per endpoint; AR-04 must prove effective authorization with real PG/HTTP cases.

| Route group | Accountable data owner / destination | Current effects |
| --- | --- | --- |
| /auth | access; AR-04 | User lockout/last-login and AuditLog; JWT/refresh issue, no inventory or payment effect |
| /users | access; AR-04 | User/UserRole/AuditLog; creates, updates and soft deletion, no stock/payment |
| /roles | access; AR-04 | Role/RolePermission; permission replacement, no stock/payment |
| /audit-logs | access; AR-04 | Read only AuditLog |
| /crm | CRM; AR-01, AR-11 | Customer/Interaction creation and metadata/engagement update; no stock/payment |
| /inventory | catalog + inventory; AR-03, AR-07 | Supplier/Product/PackageRevision/Identifier metadata; new product/CSV stock=0, quantity edits rejected; stock reconciliation read only |
| /dashboard | reporting; AR-12 | Read-only aggregates. The Dashboard displays missing supplier rates as unavailable (#166). |
| /orders | sales + fulfillment; AR-06, AR-07, AR-08, AR-11 | Create pending order immediately debits FEFO and writes OUT/allocation + CRM stats in one TX; status patch changes status only, no stock reversal or command dedupe |
| /analytics | reporting; AR-12 | Read-only analytics; estimates are not approved financial facts |
| /expenses | reporting/payments; AR-08, AR-12 | Expense CRUD; local record, not bank/provider transfer |
| /reports | reporting; AR-12 | Read-only; current-cost margin and placeholder/estimated cashflow are known gaps, not an oracle |
| /shifts | sales/payments; AR-08 | Shift create/close/delete; close CAS from #178/#204; no provider payment. Checkout-versus-close cutoff not proved |
| /product-batches | inventory; AR-07, AR-10 | Initial receipt creates lot, IN and receipt cost via shared TX; controlled status/expiry/cost correction audits; ordinary PATCH rejected; only zero/unreferenced batch deletion allowed |
| /receiving-drafts | receiving; AR-09 | Private actor/tenant draft CAS plus immutable revision, no receipt/stock/payment side effect |
| /daily-settlements | reporting/payments; AR-08, AR-12 | Calculate totals, create a local settlement and confirm once by CAS #178/#204. Not immutable financial fact redesign |
| /pos | sales + access + CRM + catalog; AR-04, AR-06, AR-07, AR-08 | Checkout command TX: order/payment records/stock/movement/allocation/result. Refund updates status only, no stock or provider transfer. Customer creation delegates CRM; staff login JWT; package resolve read only |
| /tenants | organization; AR-03 | Read current tenant plan; no write |
| /excel | catalog; AR-03, AR-07 | Exports read only; product preview no write; signed confirm imports metadata at zero new stock, existing quantities preserved |
| /accounting | integrations; AR-17 | Synchronous provider attempt then AccountingSyncLog; mock fallback and check-then-send are known gaps. Live configuration not inspected |
| /line | integrations; AR-17 | Push/multicast external messaging when configured; broadcast log write. Signed webhook currently logs follow and writes no business rows. Not executed |

## Phase 1 HTTP command coverage

The [command inventory](http-command-inventory.json) reviews all 49 mounted
POST/PUT/PATCH/DELETE entries on the product subject above. Join each method and
path to `routes` in [source-inventory.json](source-inventory.json) for its owner,
AR destination, router and handler. A POST can calculate totals or resolve a
package without changing stock. The inventory also identifies writes that change
eligibility or cause an external delivery. The historical group summary in the frozen
JSON says “upsert” for daily settlement creation. The reviewed controller calls
`DailySettlementService.create`, which issues a Prisma create.

The eight [access and expense commands](http-writers-access-expenses.json) have detailed source maps. Across all 49 routes, 31 reference original backend test cases. Three [native outcomes](../../verification/architecture-v2/ar00-v1-http-20261201/writer-outcomes.json) cover historical employee-code entry and the two supplier forms. Fifteen further commands use overlay tests against the frozen product, including seven from the detailed access and expense map. Each route now has an explicit test or a scoped execution result. The original supplier cases failed on this product subject. The follow-up corrections passed on their own recorded subject.

The [owned PostgreSQL runner](../../verification/architecture-v2/ar00-v1-http-20261201/README-runner.md) can run the three overlay suites individually. The receipts separate [access commands](../../verification/architecture-v2/ar00-v1-http-20261201/access-evidence.json), [CRM, expense and provider commands](../../verification/architecture-v2/ar00-v1-http-20261201/crm-expenses-evidence.json) and [shift, settlement and order commands](../../verification/architecture-v2/ar00-v1-http-20261201/operations-evidence.json). These are ordinary scoped paths. The `remaining` fields identify additional assertions such as concurrency, fault handling and store activation. The [original HTTP run](../../verification/architecture-v2/ar00-v1-http-20261201/receipt.json) separates the authentication/user HTTP tests from modeled settlement arithmetic.

[Writer-site mappings](http-writer-sites.json) connect all 96 source candidates to mounted commands or reads. They identify direct persistence, route or controller dispatch, hashes, comments and read-only SQL. Reviewed nested writes include order lines, payments, role links and package identifiers. Run `node --test scripts/architecture/http-command-inventory.test.mjs` for route and site joins. `verify-plan.mjs --check-source` compares the pinned source inventory to the checked-out product.
[Non-HTTP entries](non-http-entries.md) covers browser storage, download, legacy
checkout sync, devices and packaged tools.

## Quantity/payment authority and caller cutover

1. POS `PosController.checkout → CheckoutService.checkout → CheckoutCommandService.execute` uses one TX, `InventoryPostingService.debitSale/recordSale`, order/item/payment rows, numbering and result. Preserve frozen v1 intent. AR-06/07/08 own upgrade.
2. General `OrderController.create → OrderService.createOrder` uses the same inventory functions and TX, but currently creates pending order plus CRM aggregates without command dedupe. AR-06/08/11 must reconcile subtype and delivery semantics, not silently copy POS.
3. `ProductBatchController.create → ProductBatchService.create → InventoryPostingService.receiveBatch` writes product quantity, lot and IN receipt cost; released initial receipt includes audit in that TX. AR-07/09 own additive formal receiving.
4. `batch-audit.service.ts` controls eligibility/expiry/cost, not a second quantity posting channel. Ordinary batch PATCH and direct product quantity editing are rejected. AR-07/10 retain release permission/reason and post-wait expiry checks.
5. CSV creates new metadata with zero stock and skips existing SKU; Excel signed preview/confirm updates metadata without stock. AR-03/07 keep these no-quantity contracts.
6. ReceivingDraft `PUT` writes only private draft/current revision/history. Refund changes monetary status only. Neither is a receiving writer. AR-09 and AR-08/10 must introduce new explicit commands without reusing these safe boundaries accidentally.
7. Seed/Prisma migrate/reset and Docker migration startup are separate administrative writers, never permitted ordinary runtime side doors. No seed, migration, reset, production/Preview/ambient DB or device execution occurred. AR-20 governs future isolated upgrade work.

## Non-HTTP and external effects

- `backend/src/server.ts` only readiness-checks and starts Express. No durable production worker entry or runtime cron was found in the reviewed source. The test-only checkout command worker is not production background processing. AR-13 introduces durable jobs.
- `backend/package.json` 的 13 個 scripts 全部納入來源集合比對，包含 db:migrate、db:seed、db:reset；`prisma.seed` 是另外一個入口，不能由 npm db:seed 代替。`prisma/seed.ts` 會修改資料，其來源指紋必須保留。db:studio 是可編輯資料的互動管理入口，不能當成唯讀工具。
- Docker 最終 stage 的 CMD 以完整 exec-form argv 記錄：`["sh","-c","./node_modules/.bin/prisma migrate deploy && node dist/server.js"]`。來源新增 ENTRYPOINT 或改變任一 argv 都需更新並審閱清冊；未支援的 Docker 語法拒絕通過。沒有執行任何列出的命令。
- 所有 CLI 入口均驗證 kind、owner、effect、AR destination 與唯一來源指紋。Python 入口標記為 `curated`，只有既列項目的結構及指紋檢查，沒有自動發現全部 Python 入口的宣稱。
- `backend/scripts/`, root CI/test helpers and Prisma diagnostics are individually listed. Most scripts are opt-in synthetic harnesses, not automatically enabled application writers. Their guards and external environment must be independently rechecked before execution.
- Local-print-agent API/CLI can write device receipts and send BLE; Admin label client and POS receipt/scan consumers are outside the Express quantity authority. No actual paper, device/OS permission or print transport tested here.
- Existing `scripts/ocr-evaluation/evaluator.py` and `verify.py` evaluate synthetic six-field text. They are reused; no OCR engine/model installation or real-image accuracy claim.
- Accounting and LINE side effects are configuration-dependent. No external request was made; credentials/live configuration were not inspected. No payment provider integration is inferred from CARD/LINE_PAY strings.

## Historical evidence from the November 7 planning freeze

| Input | Evidence known at freeze | Reuse boundary |
| --- | --- | --- |
| #204 complete integration tree | PR body records 64 focused backend, 61 receiving controls, 23 components, Admin 490, POS 663, lint/build/audits and source review. | Reported inherited exact-tree source evidence, not tests rerun by AR-00. Read its logs/PR and final hosted artifacts before acceptance. |
| #178 settlement CAS | Modeled conditional-update tests and source review | New native simultaneous HTTP/PG close/confirm race remains NOT_RUN; finance policy still unapproved. |
| #179 receiving lifecycle | Prior bounded native snapshot/history/unknown-Back evidence | New #204 head requires its own hosted artifact review; other-owner/tenant/read-only PUT, broader navigation and real devices still missing. |
| #175 security dependencies | Reviewed dependency stack; #204 has matching manifests/locks | Do not apply #176/#177 or reinstall/rewrite locks as part of this baseline. |
| master historical acceptance | Existing harness README and source PRs in CONTEXT/ROADMAP | Old PASS/FAIL/SKIP stays with original source, scope and environment. |

Natural CI for #204 was in progress at the recorded inspection. The snapshot is
in [upstream-checks.json](upstream-checks.json). Successful job statuses are only
remote status observations; no raw-artifact revalidation is claimed. `final-alpine`
was SKIP and remains SKIP, not PASS. Refresh live PR state before dispatch.

## Limits and known gaps

The 96 write/raw candidates are a lexical aid, include read-only raw SQL and
Prisma setting statements, and exclude test code. They do not prove all aliases,
dynamic calls, database triggers or permission paths are safe. Full runtime
hashes, explicit route/model coverage, reviewed module effects and required AR
acceptance checks work together. Inventory completeness is source-level; actual
writer cutover is not complete until each entry has exact-source PG/HTTP evidence.
Formal receipt, physical returns, bin balances, reservation, immutable refunds,
source assets, outbox, device jobs and restore are outstanding, not disabled
features proven by this inspection. A nonexistent route is not a substitute for
testing later server-side activation guards.

## Migrated database guards and foreign-key effects

Two [PostgreSQL catalog cases](../../verification/architecture-v2/ar00-v1-http-20261201/database-effects-evidence.json) enumerate all nine non-internal triggers installed by the frozen migrations. They guard batch audit, package identity/revisions/identifiers, product base unit and private receiving revision history. The reviewed trigger functions either return the candidate row, check related records, or reject an operation. They add no independent business posting. The five inbound foreign keys on tables physically deleted by mounted normal commands restrict referenced batch removal and shifts with settlements. Deleting a shift referenced by orders clears those orders’ shift link on the frozen database. A future shift history guard belongs to the operations task. User soft deletion has no physical DELETE cascade. These cases verify the catalog; individual trigger behavior belongs to its module acceptance.
