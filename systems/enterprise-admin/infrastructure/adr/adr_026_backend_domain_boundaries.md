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
