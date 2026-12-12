# RC.2 reporting-time scope

Use a checkout with locked dependencies and local PG 15 tools. No caller-supplied
database is accepted; the runner creates migrated Unix-socket-only databases and
destroys its own clusters in finally. Frontend browser tests require an Admin
production build from the same checkout, a local Chrome executable, and the POS
workspace's existing Playwright dependency. From the backend directory:

    node scripts/timezone-matrix-native.mjs /absolute/path/to/pg/bin /absolute/path/to/chrome
    node scripts/store-trial-policy-native.mjs /absolute/path/to/pg/bin --timezone-matrix

On a checkout containing the independent stock correction and its fixture,
append `--with-stock` to the first command; asking for stock without that
fixture fails, it does not silently skip. Browser and stock coverage are not
claimed on runs without these arguments. These tests do not change live data.

| Source | Type / meaning | Read/write contract & check |
|---|---|---|
| `orders.business_date` | SQL DATE; Taipei business day | New POS sale's stored day, never inferred from its time of insertion. Report months compare [first date,next first date). No historical backfill. Migration `20261009010000_taipei_order_sequence`. |
| `orders.created_at` | timestamp(3) without time zone; Prisma reads/writes UTC instants | Only orders with null business date use Taipei midnight instant bounds for monthly sales, margin and cashflow. Today POS orders query creation time [start,next start), not the accounting label. Distinct legacy and posted synthetic orders tested. |
| `refund_facts.business_date` | SQL DATE, actual refund business day | Cashflow expense uses persisted refund date, not original sale date. Reuse formal store-trial journey with +60/−20, replay, and immutable close. |
| `inventory_transactions.created_at` | timestamp(3), posting instant | Cashflow purchasing proxy uses Taipei instant bounds; its financial computation is unchanged. Client and raw-DEFAULT writers are not interchangeable. |
| `daily_settlements.date` | legacy timestamp(3), caller-provided ISO datetime | Read filter is inclusive instants; not a replacement for versioned store-day DATE/close. Fixture exercises exact-boundary HTTP read. Legacy records' original intent is not inferable from timestamps alone. |
| `admin-ui/src/pages/Reports` | YYYY-MM view default | Three reports select the Taipei calendar month regardless of browser timezone. Fixed browser instant: Feb 29 16:00Z means Mar 1, not February. |
| Order exports | presentation, not business-day ledger | CSV writes UTC `YYYY-MM-DD`, XLSX `created_at` writes the full UTC ISO instant, as confirmed by decoding real responses. Existing explicit timestamp filters are inclusive; CSV uses the bounds only when both are provided. Date-only query values are UTC midnight, not a whole Taipei day. |

A real client session reports its timezone before/after the report requests. The
formal matrix separately reads it through both owner and application connections.
The March and November fixtures cover both Los Angeles transitions, ordinary
and leap/year boundaries; snapshots with a date differing from creation day test
which takes precedence. Coverage is synthetic transactions plus actual migrated
PostgreSQL, protected HTTP endpoints and a headless Chrome, not store deployment
or human acceptance.

Unchanged risks: CSV UTC dates/legacy settlement labels are not evidence of a
Taipei business day. The legacy history table formats some timestamps with browser
defaults; formal StoreDayPanel and batch trace use explicit Taipei time.
Do not reinterpret historic exports, change stored dates, or treat an SQL
DEFAULT inserted through an unidentified client as a proven UTC instant.

## Legacy date form and real row-lock coverage

The browser cell opens the legacy modal before Taipei midnight, reopens it
after midnight (no reload), then picks a date on the Los Angeles fall DST
transition. It must post the existing UTC-midnight ISO date carrier and
retrieve that exact value from the restricted API. Legacy list readback keeps
the original ISO in `time[datetime]` and distinguishes the device date from the
separately labelled Taipei date when they differ; an existing arbitrary ISO
row still appears untouched. Each Node/PostgreSQL
cell also rejects bare YYYY-MM-DD and reads back its own spring-transition
date written through the accepted legacy ISO contract. Historical rows and
the enrolled-store 409 gate do not change. The second command separately
checks the versioned policy gate and original financial/stock replay.

With `--with-stock`, each cell additionally witnesses a live application
transaction blocked by the synthetic owner's product row lock via
`pg_blocking_pids`. Only the injected expiry clock crosses Taipei midnight,
not the machine clock. Stock debit must then reject and leave the product,
lot, bin and OUT counts unchanged. This is distinct from the existing
between-read-and-final-write clock rollover check in the same cell.

See the [Time Core contract and decisions](../../../../docs/plans/2026-12-09-rc2-time-core.md).
