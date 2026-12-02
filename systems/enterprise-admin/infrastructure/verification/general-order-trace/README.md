# General-order trace: owned local HTTP / PostgreSQL acceptance

The default mode of this test-only supplement targets the existing batch trace gap in Issue 31 and
PR 108. Its product baseline is `7500af3ac984f3886db54bdb175f9eeab2ec67ae`, tree
`230593349461b23e89b3e4f1762c1fbb9b223392`, including the nullable-order fix on
PR 107. It changes no product handler, frontend, schema, dependency, workflow or
security policy. It does not complete either Issue 31 or the overall CI gate.

## Scope

The owner runner initializes a new disposable PostgreSQL cluster in the explicit
output directory, binds only 127.0.0.1, and creates a unique empty database. It
never falls back to an ambient DATABASE_URL. The default trace runs headlessly against local synthetic data. Synthetic temporary JWT secrets
exist only in the subprocess environment and are not saved in the evidence.

1. A real HTTP client/server/native-PG smoke proves same-executor connectivity.
2. The unchanged Express app's `/ready` endpoint verifies the migrated database.
3. An actual receipt POST creates 200 units and the source IN record.
4. A general-order POST sells two units and persists a null order number.
5. An actual POS checkout sells one unit with a numbered order. The batch GET
   contains both allocations, their receipt and count; quantities are 197.
6. The general-order GET returns the matching real allocation and batch.
7. Missing permission, cross-tenant identity, missing authentication, mismatched
   tenant header and missing batch reads reject without database changes.
8. 130 further general-order POSTs produce 132 real allocations. GET returns the
   latest 100 in declared order, reports 132, preserves the receipt and leaves 67
   units. A fresh Prisma client confirms durable links afterward.

The suite groups these checks into eight acceptance cases. Every read-only group
compares all public business-table rows before and after. Raw JSON response bodies
and their SHA256 values, empty/final database snapshots, database/system identity,
source hashes, statuses and cleanup receipts are saved. JWT headers are omitted.
The initial mixed two-row case and the later capped case are separate; the latter
contains recent null-number general orders, not the older numbered POS order.

## Run

Requirements: an explicitly approved local PostgreSQL installation, Python 3,
Node with this backend's installed dependencies and generated Prisma 6.19.3
client. Never pass a production or preview database URL. Installation is outside
this runner; it never downloads binaries or changes system settings.

From `systems/enterprise-admin/backend`:

    node --import tsx --test scripts/general-order-trace-guards.test.ts
    python scripts/general-order-trace-owned.py --pg-bin /absolute/owned/pg/bin --output /absolute/new/evidence-directory

The output directory must not already exist. The runner uses a scrubbed child
environment, fails before connections on invalid local ownership, and checks the
server's data directory and system identifier. The guard suite includes rejected
remote/ambient/existing-local URLs, invalid identities, a changed marker and a
present dotenv file. It is not a proof against a malicious local OS user.

Cleanup keeps append-only audit rows intact, drops only the proven-owned database,
verifies its absence, stops that cluster, checks the postmaster PID is gone, then
removes only its owned directory. Failure logs and evidence remain. An interrupted
host may prevent final cleanup; absence of a receipt is never treated as success.

## Partial single-store day

Append `--with-partial-day` to the owner runner command above. In addition to
the eight trace cases, the runner uses a separate synthetic product with boxes
as the stock unit and performs these operations over the running Express API.

| Step | Observation checked against PostgreSQL |
| --- | --- |
| Save and reopen the staff member’s receiving draft | Two lines total 10 ordered and 8 arrived. Saving the draft leaves stock at zero. |
| Create two initial batch receipts | Seven eligible released at 8.25 each and one quarantined at 9.50. Physical stock is 8. Both IN movements carry the original receipt cost and lot. |
| Register and look up a member | The same telephone returns the newly created member. Duplicate registration returns 409. |
| Sell three at 20 each for that member | Member lookup shows the same three-unit purchase. One 60 cash payment, one OUT movement and a three-unit allocation from the released lot. The stock report shows 5 physical, 4 eligible released and 1 quarantined. |
| Retrieve and replay the same command | Checkout lookup and replay return the original result. All business tables match their post-sale snapshot. |
| Request a partial refund or restock | Three separate requests carrying an amount, line quantity or restock flag receive HTTP 400. All business tables match after each request. |

`partial-store-day.json` records the command, order, payment, receipt lots,
movement IDs and stock observations. The two initial receipts use independent
batch creation, with no posted supplier order or link from the draft. Supplier
order, formal partial receipt, one-unit financial refund, physical return into
quarantine, final 6/4/2, historical sale cost and full day-end reconciliation
are recorded as `NOT_RUN`. Browser and device coverage are separate.

## Local evidence and limits

The initial execution used PostgreSQL 15.19 compiled from the official
https://ftp.postgresql.org/pub/source/v15.19/ source archive, verified against its
published SHA256, and installed only in the assistant workspace. Node 24.19.0 and
existing dependency bytes were used; this is not a fresh Node22 frozen install or
an Actions run. The runtime was not installed on the user's computer.

Preserved preparation failures:
- Attempt 1: PostgreSQL bound TCP, then stopped because the filesystem Unix socket
  path exceeded 107 bytes. The local runner now disables Unix sockets and uses
  explicit loopback TCP. No database was created in that failed startup.
- Attempt 2: smoke passed and owned cleanup passed; the suite stopped at identity
  validation because `inet_server_addr()::text` renders `/32`. The query now uses
  PostgreSQL `host(inet_server_addr())` for the exact host comparison.
- Attempt 3: eight acceptance cases and owned cleanup passed. Later ownership
  guard additions are not covered by that earlier result; the final frozen source
  must have its own run and independent review.

HTTP / API / native PostgreSQL acceptance is distinct from browser/UI acceptance.
This suite does not exercise frontend parsing, fallback rendering, screenshots,
focus, 1024px, native zoom, hardware, iPad/Safari, a real login UI, production
migration or the overall pharmacy gates. PR 108's existing Chrome synthetic-HTTP
acceptance remains separate. PR 109 and its exhausted retry budget are untouched.
No new workflow, manual Actions rerun, deployment or merge is part of this run.


## Two-store membership and checkout (#181)

From `systems/enterprise-admin`, install the locked POS workspace dependencies
with `pnpm --filter pos-ui... install --frozen-lockfile`. From `backend`, install
the locked backend dependencies with `npm ci`, generate the Prisma client with
`npm run db:generate`, and supply a local Chromium executable and PostgreSQL binaries.

    python3 scripts/general-order-trace-owned.py --pg-bin /absolute/pg/bin --member-pos-browser /absolute/path/to/chromium --output /absolute/new/member-evidence

This mode uses the same disposable cluster and cleanup as the default trace. It
builds the current POS, serves it with the current Express API on loopback, and
opens a separate browser context for each shop. Both contexts use employee login.
The fixture supplies the second shop’s tenant header on its initial login. All
subsequent HTTP requests use the credentials returned by the product. Each shop
has its own cashier, shift and product lot. The shops share a synthetic phone
number and SKU so that a mix-up is visible.

1. Receive six units per shop through the API. In the POS, create a named member,
   clear the selection, search again by phone, and use the selected member at checkout.
2. Sell one unit for cash at 20 or 25. Check the visible receipt and the stored
   member, shift, payment, lot allocation, outbound movement and remaining five units.
3. Confirm the just-completed sale is first in the member’s purchase history.
   One explicitly seeded 26-day-old order per shop also exercises personalized
   replenishment recommendations. Verify store-specific hot sellers, reorder
   forecasts and the other shop’s member lookup through the recommendations API.
4. Look up each checkout command and replay it once. Compare every public business
   table before and after all post-checkout reads and replays.

`member-pos.json` records the browser version, HTTP exchange statuses, resulting
business IDs, stock quantities and observed CRM totals. `cleanup.json` records
database deletion and cluster shutdown. The first recorded run is summarized in
[member-pos-execution.json](member-pos-execution.json). In that run, the sale
appeared in recent purchases, while the precomputed CRM purchase count and spent
amount remained zero in both shops. Physical equipment was outside this run.
