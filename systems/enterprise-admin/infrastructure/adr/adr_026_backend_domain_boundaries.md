# ADR-026 — Backend domain boundaries

## Decision

Keep the Express/Prisma modular monolith and its single PostgreSQL transaction
for a sale. A module publishes the operations its consumers use in `public.ts`.
Domain code may use pure validation and calculation functions. HTTP handlers,
Prisma clients, device access and filesystem effects belong outside domain code.
The Express app composes routes. A transaction that posts an order retains the
same transaction client through payment, allocation and inventory posting.
Reporting may join tables for a scoped read without gaining permission to write
the underlying records.

The [model owner and destination index](../plans/architecture-v2/source-inventory.json)
lists all 33 Prisma models. Catalog owns products, suppliers, package revisions
and identifiers. Inventory owns batch disposition, movements and allocations.
Sales and payments own order, payment and shift records. CRM owns customer,
tag and interaction records. Receiving owns private drafts. Settlement,
integration and access records have their own entries in that index.
The product's physical quantity field is updated by inventory posting inside
the same transaction as the underlying lots and movements.

## Existing application paths

| Operation | Caller and owner | Existing contract |
| --- | --- | --- |
| POS customer search and registration | POS HTTP controller → CRM public functions | Phone matching, recent purchases, RFM segment, numeric values and duplicate registration status. The Admin customer service still persists the new customer. |
| POS recommendations and forecast | POS HTTP controller → analytics public functions | Tenant-scoped existing queries, cutoffs and result caps. Recommendations read available source data and never debit stock. |
| Reviewed manufacturer package | POS routes → inventory's two published HTTP handlers → package service | POS permission, original namespace and literal input, revision revalidation and stock-unit conversion. Maintenance writers stay in inventory. |
| Categories, product search and exact SKU | POS routes → catalog | The list and exact match share a repeatable-read stock snapshot and original caps. |
| Staff selector, open shift and order history | POS controller → users, shifts and orders respectively | The POS projections retain their existing fields, tenant scope, batch links and Taipei day boundary. |
| Product identifier | Inventory package schema → catalog public schema | The catalog domain validates GTIN without changing supplied case, zeroes or spaces. |
| CSV / reviewed workbook import | CSV handler and Excel → inventory metadata import | CSV skips existing SKUs. Excel allows reviewed metadata updates. The inventory owner projects allowed fields and initializes new SKUs at zero stock. |
| Sale and batch entry | POS checkout, ordinary order and initial batch receipt → existing InventoryPostingService | The caller owns the transaction. Existing FEFO, checkout command and result recovery apply. |

Approval, tax, price, refund and expiry policies keep their existing owners.
The installation boundary remains backend npm with package-lock, and pnpm for
the shared UI types and both SPAs. The backend runtime does not depend on the
TypeScript compiler used by CI to inspect source imports.

## Compatibility and removal

Production consumers call their owners through public modules. Existing service
aliases preserve the original POS signatures. The current callers of those aliases are

| Alias | Repository callers |
| --- | --- |
| `lookupCustomer`, `createCustomer` | `pos.customerLookup.test.ts`, `pos.createCustomer.test.ts` respectively |
| `getRecommendations`, `getHotRecommendations` | `pos.recommendations.test.ts` |
| `getCategories` | `pos.categories.test.ts` |
| `getTodayOrders` | `pos.todayOrders.test.ts`, `order-sequence.integration.test.ts` |
| `getOrderById` | `stock-contention.integration.test.ts` |
| `getReorderForecast`, `getProducts`, `getStaff`, `getActiveShift` | No direct callers in the repository |
| POS identifier module | `productIdentifier.test.ts` |

Retire each alias after moving its last test to the owner, rechecking consumers
and verifying its HTTP response and error cases. Checkout and refund remain
transactional operations in POS.

CRM and order CSV routes still reach the inventory export controller. Roles
still uses the existing user service. Their file-specific exceptions are owned
by reporting/export and access respectively. Migrate CSV handling when the
export contract is moved, and the role/user boundary when the shared access
module is cut over. CI checks the allowed exceptions alongside the module graph.

## 上游核對與維護範圍（#181）

本次兩項採用方式均為「僅參考規格」。套件依賴、原碼拷入、改編移植三類各為零。現有 Prisma 與 Express 實作由本案維護；這次沒有引入上游執行時、原碼或衍生檔。

| 上游與固定來源 | 所見行為與授權範圍 | 本案落點及取捨 |
| --- | --- | --- |
| medusajs/medusa [create-reservations.ts](https://github.com/medusajs/medusa/blob/6791517b41d3c8e1d39c6abd7763482a03f3a48d/packages/core/core-flows/src/reservation/steps/create-reservations.ts) | 由 container 取得 inventory 與 locking，對品項 ID 去重後在鎖內建立 reservation，把識別碼交給補償步驟。該檔適用 [MIT](https://github.com/medusajs/medusa/blob/6791517b41d3c8e1d39c6abd7763482a03f3a48d/LICENSE)。[Enterprise 清單](https://github.com/medusajs/medusa/blob/6791517b41d3c8e1d39c6abd7763482a03f3a48d/ENTERPRISE-LICENSE.md) 指定 rbac、providers/auth-oidc、audit 及其轉換產物。 | Excel 只透過 `backend/src/modules/inventory/public.ts` 使用本案的商品 metadata port。匯入試算表快照不建立 reservation。AR-11 的保留量原型另需比較同批跨庫位、並行與釋放；若採用該 MIT 程式，保留作者與授權全文。 |
| vendurehq/vendure [transactional-connection.ts](https://github.com/vendurehq/vendure/blob/bdec9209462ae1cc52692bce472bb1dd23d53d5e/packages/core/src/connection/transactional-connection.ts) | `getRepository` 依 request context 的 transaction manager 選取 repository；無交易 context 時有其他路徑。Core 適用 [GPLv3 或商業授權](https://github.com/vendurehq/vendure/blob/bdec9209462ae1cc52692bce472bb1dd23d53d5e/LICENSE.md)，其 plugin exception 適用範圍不含直接搬入 core。 | `backend/src/lib/inventory-posting.ts` 接收 caller 傳入的 Prisma transaction，原有 POS／一般訂單及收貨繼續沿該入口。此次由本案 inventory service 處理逐行商品匯入；維持既有逐行回報語意。 |

上游換版時重查同檔及授權清單、比較對應行為，使用 CSV 既有 SKU 略過、Excel 新品零庫存及預覽後發生銷售的回歸驗證本案契約。兩個上游均無部署依賴，替換由本案 module 公開介面隔離。
