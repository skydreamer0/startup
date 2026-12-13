# ADR-033 — A controlled read-only slot in the inventory workbench

Proposed under [#196](https://github.com/skydreamer0/startup/issues/196).
This candidate builds on [ADR-026](adr_026_backend_domain_boundaries.md),
[ADR-027](adr_027_store_scope_and_posting_history.md) and the
[scoped inventory overview](../../../../docs/adr/rc2-stock-workbench-evidence.md)
from #297 and #298.

## Decision

Keep trusted first-party modules in the existing Express and React builds.
The composition root registers the expiry assistant by ID. Its manifest declares
one GET route, one UI slot, the existing product read capability, a strict
configuration schema, and empty subscriptions and migrations. A new module
requires a reviewed registration and a compiled view. No request or configuration
can supply executable code, a URL, a loader path, database handles or a command.

Core, module and configuration versions use positive integer contract
generations. A range includes its lower bound and excludes its upper bound.
The registry checks installation, live authorization, configuration, activation
and compatibility separately. Every dependency must resolve to a ready
installation for the same store and actor. A missing dependency, dependency
cycle, version mismatch or failed validator leaves the reader unavailable.
Each compiled reader has one unique literal route matching its ID and one local
settings source. The HTTP handler reads only the requested installation and
its dependencies. A shared dependency is checked once per request. The response
contains only the requested configuration, never its peers' settings.
Validation runs when the operator opens the slot, outside startup and checkout.
The HTTP descriptor is private and uncached. The host validates its exact ID,
version, slot, store and settings before rendering.

The host passes a copy of the current page's identity, expiry and unit fields
plus two server summary counts. The module can open an existing detail or
request the host's existing server-side risk filter. Its priority list puts
today/past first, then upcoming stock by next future date. Risk bands come
from #297, including stock that may be held, blocked or quarantined. The list
does not add overlapping quantities or authorize a sale. Only the server
summary applies across pages for the current search and category.

The host records one `MODULE_READ_DENIED` audit entry per authorized request
to a valid, explicitly disabled installation in that store. The response still
has a null configuration. Missing or other-store installations do not create
this event. The audit contains only the actor, scope, compiled module ID and
fixed reason. An audit failure withholds configuration and cannot change stock,
payments, checkout or installation state. The read-only module gets no writer.

## Operation and rollback

The optional local `PHARMACY_EXPIRY_ASSISTANT` setting is one strict JSON object.
A synthetic example is shown below.

```json
{"storeId":"synthetic-store","enabled":true,"configVersion":1,"config":{"previewLimit":3}}
```

The preview limit is 1–25, bounded by the workbench page size. Absence, a
different store or explicit disablement keeps the assistant off. Removing
the setting or using `enabled: false` stops new opens when the application
picks up the configuration. A host managed through environment variables
needs its normal authorized restart for a changed environment. There is no
remote control endpoint. A snapshot already open is discarded on close,
session change or host refresh. The slot makes no history or job changes.

Closing the reader or switching snapshots aborts pending reads. The client
stops waiting after five seconds and offers retry. The component has a local
error boundary. The stock list and POS remain independent. These controls are
for trusted readers. They cannot isolate hostile code or preempt synchronous
CPU work. Untrusted modules, durable jobs, migrations, external deliveries
(#197), devices (#198), and full cross-terminal freshness (#199) remain open.

## Verification

Run the focused tests in `backend/src/__tests__/expiry-extension.test.ts`,
`backend/src/__tests__/inventory-reader-graph.test.ts` and
`admin-ui/src/pages/Inventory/InventoryWorkbench.test.tsx`. With locked
dependencies, the generated Prisma client and a fresh Admin production build,
run the following from `backend/` in a clean synthetic checkout without
`.env`, `DATABASE_URL` or the module setting.

```sh
node --import tsx scripts/expiry-assistant-native.mjs "$PG15_BIN" "$CHROME" "$NEW_EVIDENCE_DIR"
```

The native leg reuses the nine-item workbench fixture on its own socket-only
PostgreSQL cluster. It checks a restricted runtime, unconfigured, disabled,
wrong-store, enabled and malformed settings, revoked membership, and two
synthetic checkouts. It compares batch rows, balances and movement, entry,
allocation and order counts around the reader. Browser coverage uses a private
Chrome profile, keyboard actions, synthetic taps, seven widths (320–1440 CSS px)
and 200% browser zoom. At 200% the screenshot uses a taller viewport at the
same width to include the panel. The runner tears down its servers, profiles
and database. Physical devices, Safari, assistive technology and store use
require separate evidence.
