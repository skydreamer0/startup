# RC.2 Time Core gap audit

Baseline: master `535e64b2703ff50d46bb77bc79241201bcb41ab6`. #286, #295 and
#296 remain the authority for Taipei close, reporting and expiry. The existing
RC.2 installer and database are out of scope.

## Acceptance and boundaries

- Document which value is a calendar date, UTC instant or Taipei accounting day.
  Reuse the existing time utilities and column inventory as authorities.
- Inspect raw SQL defaults, transaction clock reads, historic daily settlement,
  CSV/XLSX, receiving and browser date conversion. Pin a reproducible test to
  any proposed behavior change; do not reinterpret history or change schema.
- Extend, do not fork, the real PostgreSQL matrix. Exercise all nine
  Node/PostgreSQL timezone pairs with isolated synthetic data and application
  session checks. Record existing versus newly covered cases, nonruns and
  rollback. Keep the expiry policy (unavailable on expiry day) unchanged.
- Scope production changes to the smallest independently verified correction.
  No new API, deployment, migration, normalization of stored dates, or live data.

## Decision: one meaning per boundary, not a calendar rewrite

The existing backend utilities already define the Time Core. The model and
wire representations are intentionally different. A `Date` alone does not
identify which side of the contract it belongs to.

```mermaid
flowchart LR
  U[UTC instant with offset] --> B[business-day.ts]
  B --> D[Taipei operating day label and half-open instant range]
  D --> S[POS sequence and versioned store-day close]
  B --> E[batch-expiry.ts: exclusive per-day policy]
  E --> F[Stock eligibility and recheck after locks]
  B --> R[taipei-period.ts: label range and legacy instant range]
  R --> P[Three monthly report readers]
  L[Explicit legacy date label] --> C[UTC ISO carrier for legacy CRUD only]
  I[Printed expiry or OCR literal date] --> V[Explicit confirmation and retained source]
  V --> E
```

Do not infer a legal business date from a server cast, UTC CSV label, browser
display, or legacy settlement timestamp. Never replace the saved business
date with the current clock on replay. Wire serialization of already-known
instants is UTC ISO; timezone conversion for presentation is not a write.

| Field / path | Live PostgreSQL type | Time meaning and boundary |
|---|---|---|
| `orders.business_date`, `order_number_counters.business_date` | DATE | Explicit Taipei accounting/sequence date; no conversion at read time. A null legacy order uses Taipei creation-time bounds for the three formal monthly reports only. |
| `orders.created_at`, `inventory_transactions.created_at`, `product_batches.received_at` | timestamp(3) without time zone, CURRENT_TIMESTAMP default | Production Prisma HTTP writes read back in the operation window after all nine zone pairs; a raw INSERT omitting the column instead stores session wall time. Do not assume raw and ORM writers are interchangeable. |
| `product_batches.expiry_date`, `receipt_approvals.expiry_date` and `sale_batch_allocations.expiry_date_at_sale` | timestamp(3) without time zone | Retained UTC timestamp representations interpreted as the same printed Taipei expiry date when applicable. No normalization of stored observations. On expiry day already ineligible. |
| `receipt_deliveries.created_at`, `stock_entries.created_at`, receipt-original revision timestamps | timestamp with time zone | Delivery, entry and source processing instants, not printed dates or permission to auto-post. |
| `refund_facts.business_date`, `store_day_closes.business_date` | DATE | Refund's actual Taipei day and immutable close date, independently of original sale day. |
| `shifts.opened_at`, `shifts.closed_at`; `daily_settlements.date`, `daily_settlements.confirmed_at` | timestamp(3) without time zone | Shift/confirmation instants. Legacy settlement `date` is an arbitrary ISO instant on API, with inclusive filters. The legacy browser form submits a selected label using the existing UTC-midnight ISO carrier (as in native refund fixtures); this does not confer versioned-close semantics or imply any old instant was originally a pure date. |
| Order export CSV / XLSX | Presentation | Keep existing UTC date in CSV and full ISO instant in XLSX, inclusive explicit instants for current filters. Do not recast these as Taipei accounting dates without a separate contract. |
| Browser Admin | Presentation | Report defaults use Taipei; batch and formal close display already specify Taipei. The legacy create modal refreshes the Taipei date each open; legacy rows preserve the original instant and device-local rendering, with a separately labeled Taipei date only when different. |
| `expenses.period` | Plain YYYY-MM string | Label supplied by the report, not timestamp. Do not pass legacy analytics' environment-dependent start instant through a local Date getter and call it a formal accounting month. |

The complete actual-schema listing stays in
[`timezone-column-inventory.tsv`](../../systems/enterprise-admin/infrastructure/backend/timezone-column-inventory.tsv).
Verification entry and exact commands: [TIMEZONE-QA](../../systems/enterprise-admin/backend/scripts/TIMEZONE-QA.md).

## Corrected and deferred

- **Corrected:** old settlement form used the UTC day at module evaluation and
  sent bare `YYYY-MM-DD` to an existing ISO-required endpoint. Only the form's
  default and wire serialization change. The browser proves crossing Taipei
  midnight after page load and submission on Los Angeles' DST fallback day;
  GET confirms the exact stored ISO; list readback shows both explicitly labeled
  calendar dates when they differ while preserving the old instant. Retain
  existing null/date filters, role checks, day-close policy and archived data.
- **Characterized, not changed:** the `CURRENT_TIMESTAMP` coercion in raw-default
  writes: December isolated SQL measured +8h for Taipei and −8h for Los Angeles,
  whereas current HTTP/Prisma writers put all three timestamps inside the
  same operation's real time window. No matching omitted-column raw INSERT
  was found in the scoped runtime writers. The applied migration
  `20261203012000_scoped_access` does omit it for `LEGACY_OPENING` / `OPENING`
  inventory provenance (not purchase `IN`). The original zone of historical
  migration or import rows is unknown. Browser-local presentation outside
  legacy settlement and past export semantics are also unchanged.
  Legacy dashboard KPI (`/analytics/kpis`), trend, bonus and analytics-month
  calculations still use process-local date getters or bounds, independently
  of the three formal monthly reports.
  Changing those cohorts or adopting a historical interpretation requires a
  separate contract with the business owner; do not retroactively correct data.
- **Not claimed:** physical devices, live store datasets, history provenance
  of raw inserts, all browser timezones, package scale or deployment readiness.
  Rollback is the previous UI build at the pinned master; there are no schema
  changes, rewrites or live data actions.
