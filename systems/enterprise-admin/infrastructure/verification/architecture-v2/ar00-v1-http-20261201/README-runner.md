# AR-00 historical HTTP command acceptance

Each run extracts the backend at `671fedf7f2b2f39ecaf4f63210f439861b6bf8ff`
and copies one named Vitest fixture into its test directory. Imports inside the
fixture resolve from `backend/src/__tests__`. Use a prepared backend with the
historical package lock, installed dependencies and generated Prisma client.
The runner compares the archived lock and schema with the prepared backend
and checks the generated client's schema against Prisma's formatted source.

Run with Node 22 on PATH and a local PostgreSQL installation:

```sh
python3 run-owned.py --pg-bin /absolute/pg/bin \
  --prepared-backend /absolute/prepared/backend \
  --output /absolute/new/evidence --suite access-commands.integration.test.ts
```

Each invocation starts its own loopback PostgreSQL process, verifies the data
directory and system identifier, creates an empty database and deploys the
archived migrations. The Vitest process gets the owned connection and fresh
synthetic secrets. The selected fixture opens the real Express API. Distinct
output directories keep independent suite runs and receipts separate. The
result lists the named assertions. Initialization, migration, suite and cleanup
logs stay in that directory after the owner removes the database and cluster.

## Access administration

The access fixture logs in with synthetic Argon2 credentials. It verifies a
four-permission administrator and a reader through ordinary HTTP operations.
A second tenant has its own staff, role and permission link. Each denied
request preserves all 33 business tables. Each accepted request compares every
row outside the target records, including the second tenant's data.

| Command | Successful write destinations | Persisted result |
| --- | --- | --- |
| PUT /users/:id | users, user_roles, audit_logs | Staff name, replacement role, actor, old profile and requested change |
| DELETE /users/:id | users, audit_logs | Staff row retained with deletion timestamp and actor event |
| POST /roles | roles, role_permissions | Tenant-owned custom role and initial permission |
| PUT /roles/:id/permissions | role_permissions | Existing role retains its identity and replaces its permission set |

These four cases exercise authorized success and expected reader denial. Device
operation, concurrent editing, partial-failure rollback and live customer
records are outside this historical evidence.

## POS customer display

With the frozen pnpm dependencies available in a prepared POS checkout, run:

```sh
AR00_PREPARED_POS=/absolute/enterprise-admin/pos-ui \
AR00_CHROMIUM=/absolute/path/to/chrome \
AR00_EVIDENCE_DIR=/absolute/new/evidence \
  node --test customer-display.native.test.mjs
```

The case builds the archived POS, opens the customer window using the cashier
toolbar and observes the browser's real BroadcastChannel. Adding one item and
then a second updates the item count, line amount and total. The first clear
click leaves the order visible. Confirming clears the display. A local
read-only catalog and session fixture supplies the UI. The case records every
API request, the channel messages and the browser version. The cashier and
customer pages run in two native browser windows on one computer. Testing a
physical secondary monitor or kiosk remains pending.
