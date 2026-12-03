# ADR-029 — Receipt sources, stock entries and reconciliation

## Decision

The inventory writer records physical stock changes in the transaction that owns the command. Entries identify tenant, store, product, batch, location and disposition. The same transaction updates their balances. Each accepted delivery contributes its own receipt cost layer, including later deliveries of the same lot. Returns first enter quarantine. An inspection command with an explicit grant releases the inspected quantity.

Before posting a native receiving-draft line, lock the owner's current draft, read the immutable revision, verify its original line, and check previous delivery use. Legacy drafts have primary-store scope. Supplier-entered references remain operator assertions. A selected package requires its revision, whole pack count and matching delivered stock units. Prior approval rows with missing package evidence retain null snapshots.

Legacy aggregate reconciliation needs proof that the tenant product cache and the store lots cover the same inventory. The database records when a secondary store first exists and retains that fact through archival. Under multiple stores the legacy view reports unknown scope. Per-store replay compares ranges of entries to the stored balances for the selected product under the caller's row policies.

## Verification

Use the isolated store upgrade, receipt-source and ledger regression suites. The native receipt checks cover partial delivery, independent costs, stale source, duplicate commands, retired package replay, restricted-runtime readback and multi-store scope. Writer generation 2 requires matching opening observations, entries and physical projections. [Issue #187](https://github.com/skydreamer0/startup/issues/187)
