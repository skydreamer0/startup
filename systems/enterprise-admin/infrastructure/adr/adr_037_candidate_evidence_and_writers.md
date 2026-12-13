# ADR-037 — Architecture V2 candidate evidence and inventory writer isolation

## Status

Proposed on 2026-12-13 in the Architecture V2 review line. Operational approval and deployment remain separate.

## Context

A committed checkout can lose its response. Older clients still need to read the stored result. A previously deployed writer can also accept stock from an archived location. Read compatibility and posting compatibility therefore need independent evidence. A clean CI result on a stacked PR cannot establish the behavior of a different combined tree.

## Decision

Keep the existing Express, Prisma, PostgreSQL and React boundaries. Use the existing checkout command identity, immutable receipts, inventory entries, payment and refund facts. The inventory workbench and replenishment preview read the same data. A movement, reservation, outbox or UI cache cannot create a second financial ledger.

### Candidate lineage

- Keep each PR on its original base. Record the source head and tree, parent head, actual first-parent delta, conflicts and any integration-only commit. Include a changed ancestor once. A merge with no file changes records ancestry only.
- Attach each test and independent review to the exact source it covers. Preserve the ten-PR evidence and the pre-test twelve-PR inventory separately. A new version needs a new receipt. Record skips, failures, missing devices and blocked decisions explicitly.
- Keep software coverage, master integration, store rollout and policy approval independent. The offline decision workbench has no authority to enable a policy. Receipt indexing and OCR have no authority to approve or post a delivery.

### Read and retry behavior

- Resolve an uncertain outcome through the original scoped key. A retry preserves the original input, version and key. Reject a mismatched body or unproven recovery state. Keep legacy responses as stored, including incomplete evidence. Markers distinguish new receipts from previously unmarked ones.
- Verify permissions when accepting an operation and again after relevant waits. A request's initial permissions remain an upper bound. A change of cashier detaches the old page and in-memory projections. It leaves the original cashier's persisted unresolved command in its own scope. When the backend denies a forecast, remove its cached result. A plan restriction alone does not revoke checkout authority.
- An ordinary order immediately debits physical stock and starts unpaid. Updating its status does not restore inventory. A reservation allocates eligible availability without posting a sale. Refund registration and physical stock receipt are independent operations.

### Writer compatibility

Run a single writer generation per isolated database. Keep negative controls on their own synthetic copies. For an upgrade, stop the old synthetic writer before cloning, verify the original migration history, apply only reviewed additions, then validate the resulting checksums, scope, balances and original commands. Never grant both generations write access to an operational database on the strength of an API compatibility test.

Check batch, location, store, disposition, expiry, available quantity, live role and reservation ownership in the posting transaction. A movement within a store uses paired entries and leaves the product total unchanged. Preserve the event-time evidence for later cost calculations. Missing, conflicting or circular cost provenance must remain unknown. A later receipt price must not retroactively change an earlier posting.

A balance can include an older hold without a matching event. Keep the full held quantity out of the sellable figure. Reconcile physical entries and reservation events independently for each lot, bin and disposition. A matching physical total does not certify the source of a hold. Report an unexplained difference and preserve it for review. Do not release the difference or create a historical reservation automatically.

## Consequences and verification

The accepted source must be specified for each reader, writer, migration and combined test. Stop on a stale subject, a missing command proof, an unexpected projection difference or an incompatible writer. Do not silently repair a mismatch. Rebuilds must be repeatable and must report the original discrepancy.

[Candidate register and local verification](../plans/architecture-v2/reconciliation/phase2/README.md) links the original requirements, per-PR responsibilities and remaining gates. The [stock-entry rules](adr_029_stock_entries_and_receipt_sources.md) and [checkout facts](adr_028_checkout_package_and_refund_facts.md) continue to apply.
