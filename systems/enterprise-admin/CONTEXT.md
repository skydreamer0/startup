# enterprise-admin Context

## Product summary

PharmaSaaS supports one pharmacy's daily work: product/package maintenance,
receiving preparation, batch stock, checkout, members, labels and reports.
It is still in development and bounded acceptance, not cleared for store operation.
Two existing React/Vite SPAs (`admin-ui` and `pos-ui`) call one Express/Prisma API
and PostgreSQL database. This is a modular monolith, not separate POS microservices.

## Important sources

The frozen [Architecture V2 phase-two register](infrastructure/plans/architecture-v2/reconciliation/phase2/README.md) records each draft's base and head, the integration-only edits and outstanding acceptance conditions. See [proposed ADR-037](infrastructure/adr/adr_037_candidate_evidence_and_writers.md) for command recovery and the single-generation writer boundary. The decision workbench is offline and unapproved.

| Question | Read and authority |
| -------- | ------------------ |
| What must the product do? | [#37](https://github.com/skydreamer0/startup/issues/37) tracks all remaining work. See its [original acceptance criteria](https://github.com/skydreamer0/startup/issues/37#issuecomment-7866355955), [#31](https://github.com/skydreamer0/startup/issues/31) and subsequent confirmed decisions. |
| What is implemented or still pending? | [ROADMAP.md](ROADMAP.md#current-status), then the current PR/head and its bounded evidence. Old Draft/proposed labels and merged code alone do not establish acceptance. |
| Which V2 changes are on master, under review or still pending? | [Dated V2 reconciliation](infrastructure/plans/architecture-v2/reconciliation/README.md) maps #37, original acceptance, upstream pins, stock readers and writers, PR bases and evidence. Check live heads before reuse. For RC.2 use master and the [native host runbook](scripts/recovery/NATIVE-HOST.md). The old #303 candidate is archived. |
| Which architecture constraints apply? | The [central-host/browser deployment decision](infrastructure/adr/adr_011_production_deployment.md) and other accepted decisions in [infrastructure/adr/](infrastructure/adr/); [current architecture](../../docs/architecture.md) is a summary, not a new decision. Proposed ADRs retain their status and must be read with their actual merge/evidence record. |
| What API and model should code follow? | [API contract](infrastructure/api/api_spec.md) and its linked contracts; [Prisma schema](backend/prisma/schema.prisma) plus committed SQL migrations for constraints beyond Prisma DSL. |
| Where do I start a change? | [Task navigation](../../docs/agents/navigation.md), then the nearest MODULE and source/tests. |
| What is the UI workflow? | [Design MASTER role journeys](infrastructure/design-system/MASTER.md#role-journeys); this maps the existing requirements, not a second product backlog. |
| Which workflow applies? | [Standards](infrastructure/standards/), especially [Git workflow](infrastructure/standards/git_workflow.md) and [dependency boundaries](infrastructure/standards/dependency_management.md). |
| Where is the versioned RC.2 layer audit? | [Layer map and evidence](infrastructure/verification/rc2-layer-audit/README.md) and [maintenance checklist](infrastructure/verification/rc2-layer-audit/MAINTENANCE.md). These describe existing constraints, not new activation authority. |

An issue brief or older plan does not override the user's latest scope, stop
instruction or permission. Historical design proposals and evidence remain useful,
but do not silently promote them to current requirements or passed gates.

## Module map

| Area | Entry | Responsibility |
| ---- | ----- | -------------- |
| Admin UI | [admin-ui/MODULE.md](admin-ui/MODULE.md), `admin-ui/src/App.tsx` | Back-office routes, product/package maintenance, ReceivingDraft, batch trace, reports and label entry. |
| POS UI | [pos-ui/MODULE.md](pos-ui/MODULE.md), `pos-ui/src/pages/POSCheckoutPage.tsx` | Employee entry, cart, explicit package lookup, checkout/recovery and refund registration. |
| Backend | [backend/MODULE.md](backend/MODULE.md), `backend/src/server.ts` → `backend/src/app.ts` | Shared `/api/v1/admin` route tree, auth/RBAC, tenant-aware services and transactions. |
| Shared types | [packages/types/MODULE.md](packages/types/MODULE.md) | Frontend/shared wire types and local scan evidence; not a second persistence authority. |
| Infrastructure | `infrastructure/` | ADRs, API contracts, standards and bounded verification records. |
| Local RC trial | [Native Mac mini guide](scripts/recovery/NATIVE-HOST.md) | Finder manages native Node.js 22 and PostgreSQL 15. Keep the installed program and isolated candidate separate. [Same-version hardware gates](infrastructure/standards/production_runbook.md#mac-mini-rc2-gates) still apply. [LOCAL-RC](scripts/recovery/LOCAL-RC.md) is the legacy Compose fallback only. |
| First-party extensions | [ADR-033](infrastructure/adr/adr_033_inventory_extension_slot.md), [ADR-036](infrastructure/adr/adr_036_replenishment_preview.md), `backend/src/composition/module-registry.ts` | The expiry assistant and per-product replenishment preview independently check live product permission, store activation and version compatibility. Both use the existing workbench snapshot. Manual targets stay in memory. |
| Local print agent | [local-print-agent/README.md](local-print-agent/README.md) | Separately installed Windows Python/Bleak loopback label service; device-specific, separate from POS receipts and the central backend; not required for ordinary browser use. |

`tenant` is the isolated customer workspace; single-store scope never removes
that boundary. Backend has its own npm lock; frontend/shared packages use the
system-root pnpm workspace. There is no shared `packages/ui` extraction by default.

## Invariants to keep

- **One sale posting boundary, not all-writer completion.** POS and general orders
  use `InventoryPostingService` in the caller-owned transaction for product/batch
  debits, OUT movements and allocations. FEFO uses eligible released batches and
  Asia/Taipei expiry dates. Physical aggregate stock is not sellable availability.
  Other writers, opening/rebuild, bins and corrections remain #29 work.
- **Reserved stock (#191).** [ADR-030](infrastructure/adr/adr_030_located_reservations.md)
  binds a customer demand to one released lot and location. Regular sales use the
  unreserved remainder. Only a scoped v3 sale can consume the held units. Expiry
  blocks delivery until an explicit release records the change. Use the separate
  [reservation and physical replays](infrastructure/verification/stock-reservations/README.md).
- **Unknown is not failure.** CheckoutCommand keeps the same command identity,
  payload hash and saved result. POS persists frozen intent before POST; pending,
  unknown and conflict cannot be cleared as an ordinary draft. Query/replay uses
  the original intent; known conflict stays frozen for investigation.
- **Refund registration does not receive goods.** It changes monetary refund
  status, not stock or payment-provider balances. Physical return/inspection is
  separate (ADR-015).
- **Posted margin follows original stock evidence.** See
  [ADR-031](infrastructure/adr/adr_031_posted_margin_evidence.md) for immutable
  allocation costs, separate physical returns and monetary refunds, and the
  store-scoped monthly comparison with day closes. Unknown historical sources
  remain unavailable. Daily totals and the current-page workbook reuse this
  query. An export rechecks live grants, the reader, store, page and monthly
  totals. Current-price estimates retain their own disclosure.

- **ReceivingDraft is private preparation.** `admin-ui/src/pages/Receiving/` and
  `backend/src/modules/receiving-drafts/` provide actor-private manual saves,
  revision CAS, readback recovery and read-only history. Line checks are not
  approval to post; saving a draft leaves stock unchanged (ADR-025). A saved,
  reviewed line links to formal receiving with its owned draft ID, line ID and
  revision. The approval and delivery commands recheck the source at write time.
- **Evidence is not authority.** Scan/image/camera capture and local OCR proposals
  do not write quantities. Reviewed package revisions own conversion; unknown
  conversion cannot add a package. Label printing has no inventory side effect.
  `P1:<SKU>` identifies a product, not a batch/bin; print-time location is not
  persisted stock location (ADR-022/023/024).
- **Scoped workers.** Keep the original receipt index and opt-in local OCR processes separate.
  Check the recovery hold and live grants again before publishing. A proposal needs human
  review. A missing device acknowledgement stays UNKNOWN. See [ADR-032](infrastructure/adr/adr_032_scoped_receipt_jobs.md).
- **Isolation is explicit where needed.** The Prisma extension scopes only
  registered models/operations. Raw SQL, child relations and transaction access
  still need tenant predicates and tests; do not assume every query is safe by construction.

## Reading and evidence rules

For the architecture upgrade, start with [AR-00's versioned execution baseline](infrastructure/plans/architecture-v2/README.md)
after this context. It maps the current writers, original requirements and AR-00–23
DAG, and provides read-only plan/evidence checks under `scripts/architecture/`.
Mainline readiness uses the pinned local `origin/master` ledger; candidate PASS
alone never releases downstream work. See the baseline for AR-03 schema ownership
and AR-05 pure preparation boundaries.
It does not replace #37, authorize an action or mark policy/device/store gates passed.


Follow `CONTEXT-MAP.md` → this context → navigation → relevant MODULE → nearest
source. Read only the selected journey and affected contract/ADR. For a new task,
record exact base/head, allowed files and the smallest evidence needed to prove
its AC. Use the [dispatch contract](../../.agents/skills/triage/AGENT-BRIEF.md#dispatch-contract)
for handoff; it conveys scope, not new authority.

Separate source review, units/JSDOM, browser with synthetic HTTP, real API/PG,
and physical/store acceptance. Record PASS, FAIL and NOT RUN for the exact subject.
CI and merged PRs do not close #31/#37 or G0–G7 without their stated acceptance.

## End-of-work context rules

Inspect `git diff --name-only`. Update the relevant existing context, module,
standard or ADR when module boundaries, workflows, source-of-truth locations,
API/model meaning or architecture constraints change. Preserve historical evidence
and avoid parallel context documents. Run `./scripts/validate-agent-context.sh`
from the repository root after context edits.
