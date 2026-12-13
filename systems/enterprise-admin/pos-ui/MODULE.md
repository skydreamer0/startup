# pos-ui Module Context

The product grid shows physical units and the eligible released lot total from the
same catalogue read. The existing exact SKU lookup supplies the same figures for
scans. The recommendation shortcut resolves its exact SKU and product ID before
adding a unit, including recommendations outside the current catalogue filter.
Without an eligible quantity it directs the cashier to the catalogue. Closing
the lookup or changing the session, shift, customer, operator or draft discards its response.
A held draft is a snapshot. Checkout still rechecks stock in its own transaction.

## Customer display

Each cashier opens its own customer window from the toolbar. Opening or reloading that window
requests the current cart from its opener. Restoring a cached cashier or customer page
refreshes the snapshot. Cart edits and confirmed clear update that window.
The snapshot contains item names, quantities, unit and line prices, subtotal, discount and
total. The sale and tender remain on the cashier screen. The two-cashier regression in
`e2e/sku-acceptance/sku.spec.ts` uses a shared browser context and checks clear, close and reopen.

## Purpose

`pos-ui` is the React + Vite point-of-sale interface. It owns cashier-facing workflows, POS state, POS service calls, and POS UI tests / Playwright flows.

## Read this first for

- POS checkout, cart, payment, settlement, or shift UI work.
- POS state/store/service changes.
- POS unit, integration, or E2E test failures.

## Directory map

| Path | Purpose |
| ---- | ------- |
| `src/api/` | POS API clients and request helpers. |
| `src/components/` | POS UI components. |
| `src/hooks/` | POS hooks. |
| `src/lib/` | POS utilities. |
| `src/pages/` | POS screens. |
| `src/services/` | POS workflow services, including checkout intent and legacy IndexedDB status. |
| `src/store/` | POS state management. |
| `src/__tests__/` | POS unit/integration tests. |
| `e2e/` | Playwright E2E tests. |

## Source-of-truth documents

| Need | Read |
| ---- | ---- |
| POS roadmap / status | `../ROADMAP.md` |
| Backend API contract | `../infrastructure/api/api_spec.md` |
| Shared types | `../packages/types/MODULE.md` and `../packages/types/src/` |
| POS planning history | Use `../ROADMAP.md`, ADRs, and git history; completed POS execution plans are not kept in the active working tree. |
| Agent route selection | `../../../docs/agents/navigation.md` from repo root |

## Common task routes

### Lookup reviewed manufacturer/package identifiers

Read ADR-024 and `../infrastructure/api/product-packages.md`. The explicit
`components/PackageLookupDialog.tsx` reuses BarcodeCandidateButton and re-resolves
the chosen revision before cartStore.addPackage records its count and reviewed conversion.
The cart displays package counts and loose units. Manual quantity changes adjust the loose portion;
explicit removal changes a package count. Mixed carts submit one v2 line per selected revision
and a separate loose line through `/pos/package-checkouts`. Unknown outcomes keep their frozen
v2 body, route and fingerprint after reload. Loose-only checkout continues to use the v1 path.
Unknown conversion cannot add; editing, scope/draft/pending transitions and
unmount invalidate choices. Manual/image evidence handoff is explicit, and
`services/gs1Proposal.ts` only reads observed GS1 boundaries as read-only proposals.
Legacy SKU scanner matching/timing remains intact. Verification/current device
limits: `../infrastructure/verification/pos-manufacturer-barcode-contract/README.md`.

### Change checkout or cart behavior

1. Open the nearest POS page/component/store/service files.
2. Use `src/services/checkoutIntent.ts` for checkout payload assembly before adding page-level workflow logic.
3. Read backend API spec if requests or persistence are involved.
4. Open nearest POS tests or E2E flow.
5. Update context if workflow meaning, task routing, or API contract assumptions change.
6. Checkout recovery uses `src/store/checkoutRecoveryStore.ts`, `src/hooks/useCheckout.ts` and `CheckoutRecovery`. Authenticated checkout context scopes the frozen pre-submit intent to tenant/user, independently of modal and token renewal. Pending/unknown/conflict blocks cart mutations. The shared v1 checkout context decoder rejects missing or ambiguous identity keys. Query verifies both the command ID and saved normalized payloadHash before clearing the original authenticated operator’s confirmed intent. Unexpected status freezes the original; late replies may not change the next operator’s intent. Known conflict requires manual investigation and stays frozen through failed/successful lookup, reauthentication and refresh; it cannot be downgraded to unknown or automatically confirmed. See ADR-018 and `e2e/checkout-recovery.spec.ts`. Full offline synchronization remains separate. The older origin-wide IndexedDB records have no provable tenant/cashier. `src/services/offlineQueue.ts` checks only for records needing review. `LegacyCheckoutNotice` directs the original operator to reconcile the shift’s orders and payment records; it leaves every row intact.

### 保留交付與失聯查回

已開本人當日班、普通購物車空白且無折扣與待查回命令時，從「客戶查詢」選會員，再以「保留交付」開啟 `ReservedPickupDialog`。只操作本店、本會員的一行，以明示的基本單位交付。未標單位、到期、失權或資料過時會停止操作。頁面顯示一頁 25 筆店內查詢中符合該會員的行。保留交付無包裝換算、掛單、拆付、折扣、代銷人員、自動簽收或列印。

庫存讀取沿用兩個前端的 `packages/contracts/src/v2/reservations.ts`。清單的 `availabilityVersion=2` 與 v1 傳輸版本分開。第 2 版的 `stockEligible` 只代表該行占用仍符合交付條件，無資料或否定時僅顯示狀態，未交與已交數量均保留。查回原 v3 交付不重新估價，也不以當下門店可售量改寫原回執。

先讀 `services/reservedCheckout.ts` 的清單、明細、金額與收據驗證，再看 `checkoutIntent.ts` 和 `checkoutPayloadHash.ts`。一次一筆沿用 `PaymentModal`。獨立選取數量及付款方式，不向普通購物車補入可售量。送出前重查當班、清單權限與價格、明細最新事件。核對會員、數量和金額後才用既有 v3 API。當前門市仍是授權中介層提供的唯一主要門市。

`useCheckout` 和 `checkoutRecoveryStore` 沿用原收銀員的凍結鍵。支援 Web Locks 時，同源分頁互斥取得該鍵。保留交易另存原餘量、已交量與期限，不保存會員檔案或批號。失聯、身分不明、查無結果或失權僅能查原鍵。核對訂單、商品、付款、交付回執及查回雜湊後才解除。已知衝突保持鎖定。v1 及 v2 的重送維持原意圖與端點。詳見 [工作流程、負測與未驗範圍](../infrastructure/verification/reserved-pos/README.md)。

保留交付（v3）不是普通購物車的伺服器意圖（v1、v2）。前者以會員、批號、庫位、存量保留版本及原命令查回，不接受普通購物車的保留憑據；後者先核對伺服器意圖，再依原來的命令、版本及內容摘要執行。兩者同樣先鎖定原草稿，付款不明不得另收一次。普通交易的主管核對或結束購物車不會釋放 v3 庫存。

### Checkout across same-account tabs

The native host advertises `checkoutRecoveryVersion:2`. The POS freezes its command,
cart, displayed amount and server-issued draft watermark before reserving the transaction.
Only the creator of a fresh server reservation can send its first payment. Recovery after
reload, reconnect or a lost response queries the original ID, version, scope and hash.
A confirmed receipt remains on the server until the cashier acknowledges it. If browser
storage cannot be read, the authenticated operator can still consult server records.

Two commands with equal baskets can belong to different customers. The server returns
the matching transaction and records the candidate ID. The cashier can explicitly link
the IDs to read the original, or retain an editable second cart and confirm its own
payment. This also covers drafts opened before another device acknowledged its receipt.
A frozen conflict or unknown payment can be left on the server for the appointed
supervisor. Their review records its evidence and decision without posting a sale. The
register can continue with unrelated carts. `CheckoutCases` provides the server record
list and supervisor actions.

Web Locks still coordinate the local frozen draft. Older open tabs are refused new sale
writes by the native server and may recover already committed commands. Non-native
deployments that do not advertise this protocol retain their existing lookup/replay API.
The older two-tab HTTP fixture remains available via `cross-tab.test-config.ts`.
For an extracted native candidate, use its bundled Node to run
`pos-ui/e2e/native-business-trial.mjs <candidate-kit> <19fe60d-kit> <candidate-manifest-sha256> <output-parent> <chrome>`
from the checkout with locked POS dependencies. Use a clean environment and a
separate output directory. The driver verifies both sealed trees and creates
its own Unix-socket PostgreSQL cluster, synthetic operators, loopback HTTP/TLS
servers and Chromium profiles. The output records Chrome's input emulation and
real transaction outcomes. Physical Windows and iPad acceptance remain separate.

### Split payment and manager PIN keyboard ownership

`SplitPaymentModal` owns its focus, cancellation and function keys while editable;
loading disables editing and cancellation without changing the frozen checkout intent.
`POSCheckoutPage` suspends that dialog while the existing `AdminPinModal` is open.
The PIN dialog owns its Tab/Escape events and returns to split confirmation on cancel.
Dynamic payment-row changes and backdrop clicks recover a valid dialog focus target;
the page also blocks its checkout/function shortcuts while payment/PIN is open, even
if focus unexpectedly reaches the document body. The guard preserves native Enter
activation on controls inside the active dialog; ordinary PaymentModal stays real
in the page integration regressions rather than being replaced with a static mock.
Background inert/ARIA attributes are restored when the split overlay unmounts.
See `src/__tests__/SplitPaymentModal.test.tsx`, `POSCheckoutPage.split-dialog.test.tsx`,
`SplitPaymentModal.lifecycle.test.tsx` and
`../infrastructure/verification/pos-split-dialog/README.md` for bounded synthetic
verification and the historical blocked local Chromium/native-device boundary.
The dedicated `e2e/dialog-acceptance/run.mjs` is the current exact-head official
Chrome/synthetic-HTTP route; it has its own report/ledger guards and never reruns
the historical browser subject as evidence for the new dialog source.

### Change refund or physical-return behavior

1. Read API spec §3.8 and ADR-015. `posApi.refundOrder` registers a monetary refund status; it does not restore physical inventory or execute a payment-provider transfer.
2. Keep `RefundModal`, order lookup, checkout toasts and shift-report labels consistent with refund registration. Physical return and inspection are separate authorized operations: #276 includes a bounded quarantine trial with resale release disabled by default; full return/disposition and device acceptance remain open under #190.
3. Use `e2e/checkout-flow.spec.ts` for the real checkout-to-refund flow; backend PostgreSQL cases verify unchanged product/lot/movement/allocation balances and competing refund requests.

`e2e/stock-native/run.mjs` is the opt-in exact-head CI path for Issue #49 AC1/AC2,
reusing the owned SKU PostgreSQL service and unchanged production API. Two sandboxed
Chrome journeys cover confirmed quantities, test-injected product GET 500s,
keyboard/pointer retry, new-draft preservation and money-only refunds. Response
hashes, independent DB snapshots and exact-tenant cleanup are required; the final
SKU cleanup separately proves owned DB removal. See
`../infrastructure/verification/pos-confirmed-stock/README.md`. Login, unknown/conflict
native recovery, narrow-phone and physical-device acceptance remain separate.

### Verify frozen recovery and narrow refund dialogs

`e2e/recovery-native/README.md` describes the separate exact-head owned-PG path
for real lost-response query/replay, real conflicting checkout and a 390px
money-only refund. Its three journeys do not replace every viewport/device gate.
`useOrderDialog` is scoped to order lookup/refund: named native controls, keyboard
ownership, pending cancellation protection, background leases and return focus
through the surviving order toolbar. Financial, identity and frozen intent
semantics are unchanged. Source controls are supplemental; only a successful
new-head native run plus raw API/DB, geometry, original pixels and final owned
cleanup establishes this slice. Employee login, full POS responsive layout,
200% zoom, touch and actual devices remain separate.

### Change scanner matching or asynchronous scan behavior

1. Start with `src/hooks/useBarcodeScanner.ts`, its nearest test, `POSCheckoutPage` and `cartStore`. Automatic additions require one exact string match on SKU or a barcode already present in supplied candidates. Do not treat a single fuzzy search result as exact.
2. The hook keeps valid concurrent scan intents through product/callback rerenders. Search onChange passes its native event: matched insertText continues an unfinished keyboard source and pauses earlier effects; Enter completes it, while paste/delete/direct changes or a gap >300ms cancel older intents. Clear/hold/recall advance the in-memory draft revision. Pending/unknown/conflict or authenticated checkout scope changes permanently invalidate older requests and partial input, including ABA; unmount suppresses their results/errors. Scanner-driven search clearing does not cancel another valid scan.
3. Keep `barcodeService` timing/hardware policy unchanged. Actual Product has no barcode field; scanner fallback now uses literal tenant-scoped `/pos/products/lookup?code=...` via `api/productLookup.ts`. Ordinary `/pos/products` remains a name/SKU substring search limited to 100. `BarcodeCandidates` is ephemeral explicit selection UI; the scanner hook owns cancellation and revalidates the callback. See `../infrastructure/api/pos-product-lookup.md`. Optional barcode fixtures verify conditional matching only, not complete manufacturer-barcode lookup support.
4. See `../infrastructure/verification/pos-scanner/README.md` for RED/GREEN unit evidence and untested browser/native-input/hardware boundaries. Stock freshness, responsive layout and broader #31/G0 remain separate.
5. Historical focused-input RED at `8824dd4` is retained. Source/completion/cancellation correction passes 44 scanner cases, focused 91/91 and full POS 193/193 with type/build. Independent review is pending; these are synthetic JSDOM/unit results, not browser/hardware or full scanner acceptance. A capped quantity must not claim +1 success.

### Scanner keyboard ownership

Native controls own their activation keys: page shortcuts ignore interactive targets
and already-prevented events; the decoder excludes non-input controls while retaining
search-input scans. A completed scan consumes Enter before the page checkout shortcut.
`POSCheckoutPage.scanner-keyboard.test.tsx` combines the real page, scanner hook,
decoder and cart with synthetic API/shift adapters to exercise Tab, Enter and Space.
It is not browser or physical scanner evidence.

### Debug POS test failure

1. Read the failing unit/integration/E2E test.
2. Open only referenced POS files.
3. Read backend docs/source only if the failure crosses the API boundary.

4. For the pinned scanner/supplier browser acceptance suite, use
   `e2e/ui-evidence.config.mts` and
   `../infrastructure/verification/reviewed-ui-browser/README.md`. This suite
   verifies immutable UI subjects with guarded synthetic HTTP; its report,
   network/key-event evidence and screenshots share `test-results-ui-evidence/`.

### Verify current SKU browser behavior

Use `e2e/sku-acceptance/run.mjs` only through the exact-head ordinary CI job.
It builds this submitted POS app and owns a loopback Vite preview with no API proxy;
BrowserContext HTTP/WebSocket guards cover all pages/popups and reject unexpected
traffic. Login uses the actual employee-code UI with a locally fulfilled synthetic POST;
there is no tenant-switch UI, so tenant-switch browser acceptance remains NOT RUN.
Candidate lists and short-mobile cart controls scroll normally; payment close restores
the opener. See the ledger/geometry checks before changing fixed-position containers.
This is separate from the historical pinned scanner/supplier suite and from the five
native SKU PostgreSQL cases. The bounded 1366/1024/390px and doubled-text checks do not
establish complete POS visual, real API-to-DB, iPad/Safari or physical-scanner acceptance.
See `../infrastructure/verification/pos-product-lookup-ci/README.md`.

### Change category navigation

Use `GET /pos/categories` and the scope-keyed `pos-categories` query in `POSCheckoutPage`.
Never derive navigation from filtered or capped `/pos/products` rows. `CategoryNav`
keeps All plus tenant categories visible through search/selection; loading, empty
and retryable error states stay separate. Synthetic coverage lives in
`POSCheckoutPage.inventory.test.tsx` and `CategoryNav.test.tsx`; backend route/service
coverage is `pos.categories.test.ts`. These do not replace real database or device acceptance.

`e2e/category-native/run.mjs` is the owned exact-head GitHub-hosted acceptance
route. Headed official Chrome uses a fresh owned Xvfb display for actual tab
visibility; ambient DISPLAY is rejected and sandbox/quiescence remain required.
`category-native/native-context.ts` owns a fresh Chrome server/profile per case and
attaches to its default context with public CDP `noDefaults:true`; a second-session
focus-disable command cannot release Playwright's original capturer. A standalone
about:blank preflight and per-case trusted hidden/visible receipts validate this
prerequisite before application acceptance. HTTP/WebSocket/SW guards and actual
owned-server closure remain mandatory. `category-native/static-assets.mjs` pins
only the existing manifest and its declared icons; source/response bytes, MIME
and hash are verified, without widening API or arbitrary JSON access.
Its finite seven-case matrix retains stable navigation at 1366/1024/390px
and adds loading, explicitly injected category 403/500, manual retry, real 61-second
stale expiry/native tab focus, delayed real product reads and a real empty fixture
tenant. API/body hashes, complete DB snapshots and exact fixture cleanup are
required. Injection is test outer middleware; 403 presentation is not authorization
acceptance. No production DB, login or tenant-switch UI is involved. See
`../infrastructure/verification/pos-category-lifecycle/README.md`.

### Change POS API calls

1. Read `../infrastructure/api/api_spec.md`.
2. Open the relevant `src/api/` or `src/services/` files.
3. Open affected stores/pages/tests.

## Commands

Image decoding uses exactly `zxing-wasm@3.1.2` from the canonical pnpm lock.
After building POS, run `pnpm --filter pos-ui exec playwright test --config
e2e/image-scan.config.mts` from the system root for real local Chrome/WASM,
synthetic business HTTP, failed-asset retry, explicit selection, warm offline
decoding and close/reopen clearing at 1366/390/1024px. Output lives under
`e2e/test-results-image-scan/`. These are viewport checks, not physical-device
acceptance; cold offline startup, Safari/iPad and device resource budgets remain open.

Run from `systems/enterprise-admin/pos-ui/`:

Install through the system-root pnpm workspace (10.34.6), using only its root
pnpm-lock.yaml; do not create a package-lock or nested pnpm lock here.
See `../infrastructure/standards/dependency_management.md`.

```bash
npm run test
npm run test:e2e
npm run build
```

For the opt-in real HTTP restart/lost-response suite, use
`npm run test:e2e:http-recovery:types` then `npm run test:e2e:http-recovery` with
explicit `POS_HTTP_RECOVERY_DATABASE_URL`. It creates isolated synthetic fixture
databases and owns the API/POS processes; do not supply a store or existing server.
See `../infrastructure/verification/checkout-command/http-restart/README.md`.

## Do not assume

- Do not read admin UI unless the task involves shared behavior or shared components.
- Do not change backend assumptions without checking the API spec and relevant backend module.
- Do not infer POS roadmap completion from UI files; read `../ROADMAP.md` first.

### Opt-in scan evidence (M0-A first slice)

`src/services/scanInput.ts` contains pure keyboard/manual text adapters using
`ScanResultV1` from `@pharmasaas/types`. `barcodeService.onScanResult` emits the
pre-trim keyboard buffer only at the existing accepted Enter gate; `onBarcode`
and the cart hook still receive their original trimmed string. No UI, lookup,
cart or inventory consumer subscribes to the new stream. USB means the keyboard
route, not verified hardware; unknown bytes/symbology/FNC1 are not inferred.
Manual capture returns evidence only, without dispatch. See ADR-022.

### Manual scan evidence dialog

`src/components/ManualScanDialog.tsx` is the first manual text UI consumer of
`captureManualScan`; it does not subscribe to the USB stream. The toolbar entry
opens only a temporary read-only evidence view. Clipboard text replaces the whole
draft before textarea newline normalization, with JSON-escaped literal display.
Closing/unmounting discards it. An explicit lookup handoff opens the reviewed
package flow; capture itself has no lookup, dispatch or storage side effect.
The page blocks scanner effects and shortcuts while the dialog owns focus. Scanner
blocked transitions call `cancelBarcodeInput` to cancel partial sequences as well
as invalidate late lookups, preserving the existing Enter/300ms/min3 gate. See
ADR-022 and `ManualScanDialog.test.tsx` / `POSCheckoutPage.manual-scan.test.tsx`.
Browser/hardware and broader M0 gates remain unverified by these synthetic tests.

### Local image scan evidence

`ImageScanDialog` is reached through the POS toolbar's `圖片掃碼` button. It shares
the existing scanner-blocked boundary with the manual evidence dialog. It reads
PNG/JPEG locally through `imageScanDecoder`, displays the image and every decoded
symbol, and requires explicit selection followed by confirmation of the text.
Confirmation is temporary UI state only. A separate explicit handoff opens
package lookup for nonsegmented symbols; confirmation itself has no barcode
dispatch, persistence, cart change or inventory command. New selections
and close/unmount invalidate late results and release object URLs.

`imageScanDecoder` uses pinned `zxing-wasm` 3.1.2 with the matching reader WASM
emitted by Vite `?url`; initialization must override asset resolution before use.
There is no CDN fallback. PNG/JPEG bytes and header dimensions are bounded before
the engine loads; decoded literal, observed bytes/ECI bytes and canonical format
metadata are retained by `imageScanResult`. That adapter reports GS1 unknown;
the separate proposal reader must not infer missing metadata.
See ADR-022 and the `ImageScanDialog`, `POSCheckoutPage.image-scan`, and image
decoder/evidence tests. Actual WASM, browser asset routing and hardware/performance
evidence must be reported separately; mocked UI tests do not establish decoding.

### Local camera capture and explicit package handoff

The toolbar's camera entry opens ImageScanDialog with camera acquisition.
CameraCapture requests video only on an explicit enable click, captures one
bounded local PNG on a second click and stops all tracks before local decoding.
Retake, late media/encoding/decode, close/navigation, hidden page and interrupted
media use cancellation/cleanup boundaries; checkout identity, draft and staff
changes discard the camera session. Existing image/manual entries stay available.

Selection plus text confirmation only exposes the separate package handoff.
PackageLookupDialog remains the sole reviewed mapping/revision authority; no
automatic cart or inventory effects are introduced by camera capture.
ADR-022 records provenance and resource limits. CameraCapture, ImageScanDialog
and POSCheckoutPage.image-scan tests cover synthetic lifecycle/integration.
The existing exact-head e2e/dialog-acceptance runner includes camera.spec.ts,
generated fake Y4M, real local WASM and sealed camera/geometry/font evidence.
Fake video and synthetic HTTP are not physical camera, OS permissions or real
API/PG acceptance; hardware/LAN HTTPS/offline installation/8 GB performance gates
remain open. Current-source CI and independent pixel review must accompany the PR.

### Reviewed browser provenance

`e2e/ui-evidence/provenance-proof.mjs` is the metadata-only CI preflight.
Its existing read-only ephemeral token is step-scoped; `run.mjs` accepts only the
verified run/attempt-bound proof and never receives that token. Keep immutable
API corroboration, local source/setup checks and failure diagnostics fail-closed.
See `../infrastructure/adr/ci-reliability-and-selection.md` before changing this
contract or the required-job aggregation in `.github/workflows/ci.yml`.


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

### Existing POS pointer reachability and payment cancellation

Issue #31 source package `STARTUP-POS-LAYOUT-CANCEL-NATIVE-20261020` adds a bounded
`e2e/layout-native` acceptance at 1440×900, 1024×768 and 1180×820, each pointer and
Chrome touch-capable. The real employee-code entry is followed only by existing
GETs. Twelve products, total 240, ordinary payment/split/shift cancellation and
existing clear confirmation must preserve the cart and all 33 raw database tables.
PaymentModal now owns idle/pending keyboard focus, isolates the background, yields
to the existing PIN overlay, and restores its opener without stealing a newer
surface's focus. Financial and authentication policy are unchanged. Native PNG,
geometry and owned cleanup remain required; local jsdom/adapters/PGlite are not
native acceptance. See the harness README for exact scope and limitations.

### 依原付款登記部分退款

從訂單查詢開啟退款視窗，選「部分退款」，從後端提供的原單明細及付款列選擇來源。前端保存 command ID、revision 與精確字串，確認收據的原訂單、明細、付款、金額、數量與版本一致後才清除。結果未知時可關閉視窗；重新開啟同筆訂單直接返回待核對命令，不能改送整單退款，也不自動重送。重送遇到撤權時保留原意圖；同一 ID 的內容衝突會持續凍結，待人工核對。金流政策由後端決定，實物退回另由庫存過帳頁操作。

Under TEST_ONLY_V1, a fresh split-tender checkout rejected with HTTP 422 and REFUND_SPLIT_TENDER_UNSUPPORTED leaves the cart editable for a single-tender payment. An ambiguous retry keeps its frozen command. Previously committed v1 split receipts still use the existing replay and lookup paths.
