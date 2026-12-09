# RC.2 Store inventory overview: source and acceptance note (#288)

Read-only, current authenticated store. This is a snapshot for staff; checkout still revalidates under its own locks.

| Wire value | Evidence / limits |
|---|---|
| Product, SKU, category, strength | Tenant-scoped catalog; category joined in the same tenant. |
| stockUnitLabel | Reviewed base unit on Product. Not inferred from a name or a batch. A recorded base quantity does not prove how many unopened boxes exist. |
| bookQuantity | Full sum of scoped StockBalance rows, never tenant Product.stockQuantity. No local capture is unknown, even with a tenant total of zero or a positive catalog cache. |
| sellableQuantity | Net of per-balance reservations, using the POS released lot/disposition and Taipei cutoff. Expiry day is ineligible. Unknown bin, negative quantity, unexplained lot/ledger disagreement or conflict with the tenant POS projection prevents a trusted answer. This is not a stock reservation. |
| blockedQuantity / quarantineQuantity | Whole-batch or balance disposition; blocked wins, then quarantine. Returned goods remain in quarantine even on a released lot. An archived bin is not a blocked batch. |
| expiredQuantity / nearExpiryQuantity | Separate, overlapping risk dimensions; expired includes today, near is tomorrow through local day +30. Do not add these to disposition totals. nextExpiryDate is the next future expiry with positive local balance. |
| reservedQuantity | Local reservations, not deducted a second time from ineligible stock. |
| safetyStock / summary.reorder | Null. The catalog default has no proven store-level policy. No purchase recommendation. |
| sourceObservations | Exact decimal strings from stored store balances and physical lot projections, or null when absent. Diagnostics only; negative observations are retained. |
| locations | Three distinct current bins for the row at most plus the full distinct count. This preview does not limit underlying quantity aggregation. |

The owner-only writer activation verifies the migrated opening and prohibits generation-1 postings. The read model **also** requires an actual local SKU posting anchor and scoped balance rows, rejects unverifiable historical movements, and compares each lot and each (store, product, bin, lot, disposition) ledger key. Projection equality by itself is not proof of historical completeness. The tenant product cache cannot be used as this store's absolute stock. A single-store tenant can use that cache as another discrepancy check; any store can use it only as the upper bound imposed by existing checkout. A discrepancy in physical stock versus independently supported book may leave a known book with unknown net saleable. No opening balance, backfill or corrective transaction is created.

Search and category restrict the scope of summary counts; risk filters restrict returned rows and total, not their own facet counts. Filters are evaluated before deterministic pagination. Near-expiry results put the earliest next physical expiry first across pages; quarantine warnings do not make a lot eligible for FEFO checkout. Both categories and the entire aggregate use one Repeatable Read transaction; the database role, tenant/store context, RLS and fresh capability check remain in effect. The API rejects scope/query injection and invalid sizes. V1 only allows the primary store per authenticated tenant; this is not a multi-branch selector.

## Native acceptance

From a clean backend source tree without a .env, install locked dependencies, generate the existing Prisma client and run:

    npm run build
    node scripts/inventory-overview-native.mjs <PG15-binary-directory>
    node scripts/timezone-stock-native.mjs <PG15-binary-directory>

The owned helper creates a fresh socket-only cluster, two migrated synthetic databases, restricted app role and disposable credentials. No existing database URL or patient/store data is used. Real HTTP login, purchase receipt, POS lookup, checkout, physical return and #294 drilldown use the application, not a mocked handler. Backend acceptance includes:

- 85 catalog units with no local ledger vs a genuine zero after receipt and depletion; missing entries, orphaned movements, wrong per-key splits even when totals match, unknown base unit, negative physical source and lot/balance discrepancy.
- Released/reserved/returned/blocked cases; expiration at Taipei midnight and day +30 vs +31; a 201-row aggregate and a late-page filtered query over 1,500 synthetic catalog items.
- Tenant and store isolation, revoked membership, and a real scoped batch list/detail. Identical labels may exist across stores for different products and across tenants. The present schema prohibits the same tenant/product/label duplicated into another store; the fixture verifies the constraint rather than weakening it.
- Three reviewed packs × 30 = 90 base units; a 2-pack claim for the same 90-unit delivery is rejected. Sale 1 then physical return leaves 100 book / 49 saleable / 21 quarantine. A 10-unit released batch with 2 reserved and a separate 5-unit product ceiling yields unknown; real checkout rejects demand of 6.
- The GET alone leaves business movement/entry counts, balances, lots, order count, bin count and audit record count unchanged. Mutations in the runner are separately identified synthetic actions.

Real Chrome is a separate integration harness from the UI branch; browser/device/user acceptance is not claimed by this API PR. No changes to DB schema, operational policy, production data, application publication or installation.
