# admin-ui Module Context

## Purpose

`admin-ui` is the React + Vite back-office web app for enterprise operators. It consumes backend APIs, shared types, and UI components to manage pharmacy operations.

## Read this first for

- Back-office page, component, hook, layout, or API-client work.
- UI tests for admin workflows.
- Changes that affect admin navigation, data display, or interaction patterns.

## Directory map

| Path | Purpose |
| ---- | ------- |
| `src/api/` | Admin UI API clients and request helpers. |
| `src/components/` | Reusable UI components. |
| `src/contexts/` | React context providers. |
| `src/hooks/` | Shared UI hooks. |
| `src/layouts/` | Layout shells and navigation structure. |
| `src/lib/` | UI utilities and shared frontend helpers. |
| `src/pages/` | Back-office feature pages such as CRM, Inventory, Orders, POS, Reports, and Shifts. |

## Source-of-truth documents

| Need | Read |
| ---- | ---- |
| UI design sources and receipt acceptance | `../infrastructure/design-system/MASTER.md` and `pages/batch-receipt.md`; execution evidence in `../infrastructure/verification/batch-receipt-uiux/` |
| Backend API contract | `../infrastructure/api/api_spec.md` |
| Shared types | `../packages/types/MODULE.md` and `../packages/types/src/` |
| Architecture constraints | `../infrastructure/adr/` when UI architecture changes |
| Agent route selection | `../../../docs/agents/navigation.md` from repo root |

## Common task routes

### Reopen a private receiving draft

The New action in `src/pages/Receiving/ReceivingDraftPage.tsx` allocates a UUID
for a blank draft. Reopening that tab's original `?draft=new-<UUID>` address
queries the same ID under the signed-in actor. A failed read offers retry;
a committed draft reopens with its saved revision. The manual save and GET
readback compare titles using the server's whitespace normalization.
版次歷史使用同一服務的確切版本；具有原圖讀取權才可查詢及下載該版本的 READY 附件。
歷史區不提供上傳，即使目前版可上傳。切換草稿、版本、身分或權限時，不保留上個畫面的原圖結果。

### Open daily work from the Admin dashboard

`src/pages/DashboardPage.tsx` links product readers to their private receiving list
and to reconciliation with the server-side quantity difference filter enabled. The Admin client and backend validate reconciliation pages with the shared v1 Zod contract in `packages/contracts/src/v1/stock-reconciliation.ts`.
The existing list API counts all owned drafts. It does not classify incomplete
review for the dashboard. Reporting queries are separate from these links and
are scoped to the signed-in profile, auth generation and backend capabilities.

### Maintain reviewed product/package mappings

ProductListPage opens `pages/Inventory/ProductPackagesDialog.tsx` through
`api/productPackages.ts`. Read ADR-024 and `../infrastructure/api/product-packages.md`.
History/source/actor and one-way retirement are retained; stale writes require
refreshed history and explicit reselection. No stock/price writes occur here.
Auth identity changes discard old reads/drafts. Real API/PG browser evidence is
tracked in `../infrastructure/verification/pos-manufacturer-barcode-contract/README.md`.

### Manage a single located reservation in Orders

Open **訂單 → 預訂保留** at `/orders?view=reservations`. The existing sales
form still creates an order and debits stock. Reservation entry uses the
separate `pages/Orders/ReservationPage.tsx` and the existing #308 inventory
commands. It never collects payment. See [Admin acceptance](../infrastructure/verification/reservation-admin/README.md)
and [ADR-030](../infrastructure/adr/adr_030_located_reservations.md).

- **核對保留量** reads the existing product replay only on request from the details dialog.
  Totals cover the entire store for that product. A missing selected batch or location,
  an empty result, a negative quantity, a stale read or a mismatched trail requires review.
  This action never changes inventory or resolves a pending command.
- `api/reservations.ts` projects authorized lists, live scopes, narrow CRM
  choices, product and lot candidates, and immutable history. The queue includes
  overdue holds until explicitly released. Use the shared reservation page
  and details contract. Suppress new holds on pre-guard pages. A missing or
  false stock eligibility observation blocks renewal and delivery only.
  V1 stock reconciliation remains a gross pre-expiry count. Use the stock
  workbench to inspect the current store. ACK always refers to an actual
  delivery order and may follow closure of the remaining quantity.
- `api/reservationIntent.ts` uses the scoped v2 command hash and keeps a
  receipt expectation in the original tab. Query uncertain results by the
  original key. Never clear a conflict on a new login or replay a POST.
- Session changes and denied reads hide earlier data. A newly opened form
  can issue CRM reads only with its original permission. Keep transient
  customer labels and API payloads out of navigation and persisted state.

### Change an admin page

1. Open the nearest file under `src/pages/<area>/`.
2. Open referenced components, hooks, and API client files only as needed.
3. Read backend API spec only when request/response behavior is involved.

### Change medicine/product labels

`pages/Inventory/ProductListPage.tsx` edits Product's optional medicine identity fields and opens `components/MedicineLabelDialog.tsx` for a selected Product. The dialog requires reviewed Chinese name, English product name, generic name, NHI code, full licence number and valid SKU, plus an actual storage location entered for this print. The Chinese line uses Product.name verbatim; strength and dosage form remain optional product metadata. The local renderer shrinks the three name lines independently and rejects field-specific overflow before preview or send. Changing that location invalidates preview approval. It then calls the workstation-only `services/localLabelPrinter.ts`. The Python contract and installation live in `../local-print-agent/README.md` and ADR-023. Its QR is `P1:<SKU>` for internal product identity; no Code128 or lot identity is produced. The print-time location does not persist to Product or batch inventory. Never store the local token in a frontend bundle or browser persistence, infer physical success from BLE ACK, or route the workstation request through the cloud API. Exact store origin/browser permission and local-API physical output remain acceptance gates.

### Change an API client

1. Read `../infrastructure/api/api_spec.md`.
2. Open the relevant `src/api/` file.
3. Open affected page/hook consumers.
4. Update context if API contract meaning or source-of-truth routing changes.

### Change product Excel import

1. Read API spec §3.9 and ADR-016. This is master-data import: quantities are not inventory postings; existing stock stays unchanged and new products start at zero.
2. `src/components/ImportProductsModal.tsx` pairs preview identity with the selected File and must send that token through `src/api/excel.ts` on confirmation. Changing the file or a rejected confirmation requires preview again.
3. Use the nearest modal tests for file/token pairing and recovery. Backend `excel-import.integration.test.ts` supplies real PostgreSQL stock-preservation and preview-integrity evidence.

### Change initial batch receipt

1. Read API spec §3.10 and ADR-017. Product metadata cannot edit physical stock; receipt is the batch creation operation and unreviewed stock defaults to quarantine.
2. `pages/Inventory/BatchListPage.tsx` consumes paginated product data, sends a complete expiry date and refreshes both batch/product queries after receipt. Show API errors and keep expiry/inspection states distinct, using Asia/Taipei dates.
3. `src/__tests__/batchReceipt.test.tsx` exercises the real AuthProvider and receipt client through synthetic HTTP-boundary fixtures. `create:products` gates receipt; `release:product_batches` additionally gates RELEASED with a trimmed 1–1000 character reason. QUARANTINE/BLOCKED omit the reason. Keep failed drafts and inline permission/error states, block duplicate submission and cancellation while pending, and reset cancelled drafts. These JSDOM cases do not replace a real API/browser receipt flow. Physical return uses a separate authorized operation; #276 includes a bounded quarantine trial, not automatic resale. Broader return and device acceptance remain open under #190.

While either batch or product queries are paused, keep the unsent receipt draft and
block submission. Do not report a paused batch list as empty. Require both reads
to finish successfully before allowing a new receipt. Reconnecting never submits
the draft or acknowledges an uncertain write. The optional browser journey in
[`inventory-overview-browser.mjs`](../backend/scripts/inventory-overview-browser.mjs)
checks the expiry filter, a paused draft and keyboard return against the isolated API.

### Review expiry on the store workbench

`InventoryWorkbench` hosts the optional `InventoryExtensionSlot` for a valid
snapshot. On explicit open the slot checks the server descriptor, then passes
only visible expiry fields to `ExpiryAssistant`. Keep per-page priorities
separate from the server's cross-page counts. Scope changes cancel pending
reads. The original product detail and risk filter retain navigation.
See [ADR-033](../infrastructure/adr/adr_033_inventory_extension_slot.md).

### Compare a manual target in a selected product

`InventoryDetails` hosts a separate instance of that slot. The descriptor is
rechecked on open and before calculation. `ReplenishmentPreview` compares a
one-time target with verified net sellable units. Keep targets and results
local to the selected item, login and snapshot. Never derive availability or a
store threshold from the product master. See [ADR-036](../infrastructure/adr/adr_036_replenishment_preview.md).

### Change inventory product pagination

1. `inventoryApi.getProducts` consumes ApiSuccess<InventoryProductPage> with total/page/limit/data, not the shared meta/items pagination types.
2. `ProductListPage` keys reads by page, lowStock and submitted SKU/name search; search is retained in the URL and reset to page one on submit. filter changes reset page one. Pending/error data is unavailable, no previous-page placeholder is shown, and server total reductions only clamp downward to the new last page. Supplier selection/draft handling is independent.
3. Product navigation stores the existing `page`/`lowStock` and selected `productId` in the `/inventory` URL. `ProductBatchesView` reads only that product through the existing batch-list API; `api/productBatches.ts` checks the wire envelope and product identity. Read-only batch quantities retain safe signed integers, including anomalous negatives; negative rows and a visible count warning require manual investigation without changing stock or relaxing receipt/write rules. Back/Forward and return preserve the list location, while user-scoped abortable queries discard old reads. A focused trace control reveals itself by the nearest bounded horizontal movement of its own table container, preserving page/vertical position and the visible focus ring; disabled or already-visible controls do not scroll. Each current batch row can open the existing read-only `BatchTraceDialog`; selected details are discarded on product/user/permission changes, batch refetch or error. No receipt, correction, stock or money mutation is part of this view. The actual-entry/API/owned-PG driver and evidence limits are in `../infrastructure/verification/admin-trace-native/README.md`. See `src/__tests__/productBatchNavigation.test.tsx` and `../infrastructure/verification/product-batch-navigation/README.md`.
4. `src/__tests__/productPagination.test.tsx` uses real clients with synthetic HTTP-boundary fixtures, deferred responses and BatchList cross-page options. Evidence/union checkpoint and reproduction are in `../infrastructure/verification/product-ui-pagination/README.md`. JSDOM is not browser/real HTTP acceptance.

Batch lists and source dialogs use the current reader session and grants in their query keys. A paused read hides the previous quantities or allocations until an authorized response arrives. List refresh closes the trace. If the original button was removed, return focus to the same batch in the refreshed list or the page heading without overriding a new keyboard destination. The [inventory workbench browser journey](../backend/scripts/inventory-overview-browser.mjs) exercises offline trace, reconnect and keyboard return against an isolated store. Reopening a trace requires a new selection.

### Change financial or inventory reader lifecycle

The five reader roots also use `pages/useReaderFocusReveal.ts` to reveal only their current enabled control after focus/resize, preserving the full 3px outline plus 3px offset with nearest, clamped movement through its own scroll ancestors. No already-visible/unrelated control moves; unmount cancels pending work. Native checks require all four ring edges to remain visible.

The five reader pages opt into `pages/ReaderControls.css`: 44px controls, visible keyboard focus, wrapping period/sort controls, responsive cash/margin summaries and named keyboard-scrollable tables. Keep these selectors under `.admin-reader-page`; do not apply them globally or hide page overflow. `readerControls.test.tsx` checks CSS/DOM contracts; the native reader package separately proves real geometry and ArrowRight scrolling.

The three `pages/Reports/` pages, `InventoryAnalyticsPage` and `SupplierListPage`
use the existing `useGuardedRead` cache-owner contract. Query keys include the
current reader ID and all HTTP reads consume AbortSignal. A 401/403 latches data
unavailable for that query until a non-aborted authorized success; generic errors,
remounts, actor changes and late canceled success cannot revive denied data.
Ordinary failed refreshes may retain previously authorized data with the stale
notice. Retry is query-local, including separate trends and supplier ranking.
Estimate disclosures and existing amounts/ranking formulas remain unchanged.
Actual-entry/real-API/owned-PG scope and unverified operational limits are in
`../infrastructure/verification/admin-readers-native/README.md`.

### Check monthly posted margin

`pages/Reports/PostedMargin.tsx` is shared by the existing margin and ranking
pages. The reader requires reports, products and shifts read grants. A basis
switch suspends the estimate queries. Validate decimal strings and the requested
page in `api/postedMargin.ts`. Unknown amounts stay visible as 待核對. Pending
unpaid issues use a count and text guidance without links to orders. A denied
refresh drops inactive posted pages and sorts. Verify the daily sums against the
same month, even if a payment has no matching product lines. The page-only XLSX
action (`pages/Reports/PostedPageExport.tsx`) requests a fresh authorized read
using the displayed fingerprint. Scope or page changes cancel pending downloads.
A denial removes all posted pages. A changed report requires an explicit refresh.
Follow a product to the existing
inventory workbench to check current availability, reservations and expiry.
See [the browser checks](../infrastructure/verification/posted-margin/README.md).

### Change supplier list consumption

1. `inventoryApi.getSuppliers()` unwraps the existing `ApiSuccess<Supplier[]>` wire envelope once and returns `Promise<Supplier[]>`. `ProductListPage` options and `SupplierListPage` rows consume that array directly.
2. Keep successful empty, loading and failed supplier queries distinct. Retry is an explicit button and must not submit the product form. Missing/error/refetched options must preserve the current supplierId, visible selection and draft; no query effect may reset them or select the first option.
3. `src/__tests__/supplierLists.test.tsx` uses typed synthetic wire fixtures through the real inventory client with only HTTP methods mocked. Execution evidence is in `../infrastructure/verification/admin-suppliers/README.md`; product pagination, backend low-stock filtering and full #31/G0 acceptance remain separate.

### Debug a UI test failure

1. Read the failing test.
2. Open the component/page under test.
3. Open only the hooks or API mocks referenced by that test.

## Commands

Run from `systems/enterprise-admin/admin-ui/`:

Install through the system-root pnpm workspace (10.34.6), using only its root
pnpm-lock.yaml; do not create a package-lock or nested pnpm lock here.
See `../infrastructure/standards/dependency_management.md`. Vendored shadcn CSS
and its license/provenance are in `src/styles/vendor/`; no CLI dependency is needed.

```bash
npm run test
npm run lint
npm run build
```

## Do not assume

- Do not read backend source files unless API behavior, auth, or persistence is part of the task.
- Do not hardcode fake operational data when real API data is expected.
- Do not infer feature completion from UI presence; read `../ROADMAP.md` for progress.

### Change batch field corrections and history

1. Read `../infrastructure/api/batch_field_audit.md` and ADR-020. Ordinary batch
   PATCH no longer edits expiry, status or cost. `BatchAuditPanel.tsx` uses the
   three reason-required correction endpoints plus paginated immutable history.
   INITIAL_RELEASE history starts at `{exists:false}`, not a fabricated prior lot.
   Receipt reason UI lives in `BatchListPage.tsx`; ADR-021 supplies the unique shared
   audit model. Current UI evidence and remaining gates are in
   `../infrastructure/verification/initial-release-reason-ui.md`.
2. Keep permission denial, request uncertainty, history failure and empty history
   distinct. Preserve failed drafts and do not show success after a rejected write.
   Disable repeated submission and closing the panel while its write is pending.
3. `src/__tests__/batchAudit.test.tsx` exercises the real API client through mocked
   HTTP methods; these tests do not replace actual browser or native DB acceptance.

### Read batch receipt and sale provenance

`BatchListPage` and the product-scoped `ProductBatchesView` open the same read-only
`BatchTraceDialog`. The global batch list opens it without changing its current
expiry filter or starting a mutation. Both lists pass the selected row button to
the dialog for focus return, including touch input where the table or filter
can retain focus. A removed or disabled button cannot receive focus.
`api/batchTrace.ts` validates the existing
`GET /product-batches/:id` envelope, requested batch/tenant identities, linked IN
receipts and sale allocations. It exposes only the latest 100 sale allocations
and the server total; an empty link set means unknown history, never proof of no
receipt or sale. It does not calculate balances, money or opening stock.
The query is user/tenant/batch-scoped, abortable and discarded after unmount;
auth identity/permission changes forget the open selection. Loading, 403, 404,
failed refresh and successful empty histories remain distinct. Tests use the
real read client with synthetic HTTP, not backend authorization proof. See
`src/__tests__/batchTrace.test.tsx` and
`../infrastructure/verification/batch-source-trace/README.md`.

The existing Admin CI Chrome harness (`../pos-ui/e2e/admin-margin-warning/`)
retains its original 22 warning cases and adds two batch-source journeys at
1366×768 and 390×844. It reuses the same build, GET-only synthetic HTTP boundary,
sandboxed Chrome, CJK glyph/PNG evidence and owned-process cleanup. The extension
adds no job/service/environment and does not validate real API/DB, 1024px, native
200% zoom or physical devices. Native CI evidence remains subject to independent
artifact review; the separate local browser route was blocked by socket policy.


## Authentication intent and cache handover

`hooks/useAuth.tsx` binds each profile/login operation to an abortable process-local
identity generation (`api/authSession.ts`). Logout, a new login, demo selection and
unmount invalidate old results. `api/requestLifecycle.ts` captures request identity
synchronously and keeps token snapshots in a private WeakMap, so superseded401 or
refresh responses cannot replace/clear the current actor or replay an old request
with a new actor's credentials. Session endpoint401s are not automatically replayed.
`hooks/AuthCacheBoundary.tsx` clears and cancels the shared QueryClient at identity
transitions; query-local denied-read guards remain in force. LoginPage keeps its
submitting/error UI mounted and provides associated field labels and an error alert.
This is a client lifecycle boundary, not JWT revocation, a new permission grant or
a rollback of server writes. See the exact-source evidence and synthetic native
limits in `../infrastructure/verification/admin-auth-handover/README.md`.

## Existing batch entry read acceptance

`src/api/receiptProducts.ts` validates the existing paginated inventory response before `BatchListPage` publishes product choices. Invalid rows, inconsistent page/total/limit, duplicates and non-progress pages stay inside the existing retryable form read error; retry retains the unsent draft. No receipt submit, release permission, price or API policy changed.

The owned browser runner is `../pos-ui/e2e/batch-entry-native/run.mjs`, with the production API fixture in `../backend/scripts/admin-batch-entry-browser-fixture.ts`. It reuses the same-head built Admin from the successful preceding package acceptance step, allows only exact owned GET reads, validates all 33 raw tables before/after, drains HTTP before exact-ID cleanup, and records immutable originals. Its bounded scope and unexecuted gates are in `../pos-ui/e2e/batch-entry-native/README.md`.

### 正式庫存過帳與日結查核

`src/api/stockWorkspace.ts` 由庫存過帳與草稿行收貨共用。按本次身分與商品核對回應，沿用原本的逐筆核准、交貨與待核命令。頁面標示台北查詢時間、截斷範圍，以及分開的批次狀態與庫存處置。舊版未回傳的查詢時間、效期日或截斷旗標一律顯示未確認。切換商品、換人或失權不沿用舊清單。詳見[工作區驗證](../infrastructure/verification/stock-workspace/README.md)。

側欄的「庫存過帳」開啟 `/inventory/operations`。選商品、庫位及正式訂購行後，可核准到貨分配、對該版本過帳，再讀回各次成本來源與批次餘額。退回須指定原出庫，檢查放行須另送命令。未確認時以原命令重送；若查回時被拒絕，分頁繼續保留原始內容。已確認回滾的業務拒絕可更正後重送；包裝數量不符時，保留本次分頁的表單供修改，不自動再送。同一命令 ID 對應不同內容時會凍結並提示人工核對。私人草稿保存後，每一已核對行可直接進入「辦理收貨」。頁面從伺服器查回本人草稿的現行版次，帶入商品、批號、效期與已登錄的數量及成本，讓操作者選訂購行、填分配、核准並過帳。舊版連結須返回草稿重新核對。

「班別管理與日結」的「日結報表」新增逐筆檢視，採台北營業日與後端實際付款、退款事實。確認保存指紋對應的明細，結算後事實改變時保留原快照並提示；未知歷史阻擋確認。讀取被拒絕時移除該讀者所有日期與頁碼的日結快取；重開、暫時錯誤或再授權本身不恢復明細，直到對應日期與頁碼讀取成功。

選定商品後，「比對此商品流水」以本店庫位、批次與處置逐組顯示帳存、流水重建及其差額。無資料標示 UNKNOWN。舊差異頁收到 RECONCILIATION_SCOPE_UNKNOWN 時會隱藏前次快照，提供本店流水比對入口。

### Receiving original OCR review (local pilot)

[本機工作候選](../infrastructure/api/receipt-ocr-jobs.md)在 `ReceiptOcrQueue.tsx` 沿用同一個核對面板。先查詢，再由人員送出或取消。回應失聯先查回，重排須指定已取消或達上限的前序。重載後可重新查詢。開啟建議先核對來源與權限，逐欄手動核對開始後隱藏佇列操作以保留筆記。既有手動建議檔與純人工收貨可獨立使用。

On a current saved draft, staff with original-read authority may compare a bounded, unsigned proposal against the exact READY PNG. Opening a proposal, confirming a field, and exporting the binding all verify original-read access and the current draft revision again. On restored page visibility, revalidate before redisplaying original pixels or proposal notes; this is not real-time revocation in an already visible, idle tab. Historical originals remain view/download only. Per-field notes and checkmarks are transient and are never saved as stock or receipts. Since #277, a human may explicitly carry confirmed values into an unsaved draft; a separate Save is still required and neither step posts stock. See [local Vision workflow and acceptance limits](../../../scripts/ocr-evaluation/vision/README.md).
