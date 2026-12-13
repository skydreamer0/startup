# Architecture Decision Records (ADR)

## 1. Context
At [startup], we maintain this directory to record significant architecture decisions. This practice ensures that the "Why" behind our technical choices is preserved for current and future engineering team members, following Big Tech (Enterprise) engineering standards.

## 2. Methodology
Each ADR should follow the standard format:
- **Title**: Short and descriptive.
- **Status**: `Proposed`, `Accepted`, `Deprecated`, or `Superseded`.
- **Context**: What problem are we solving?
- **Decision**: What is the chosen solution?
- **Consequences**: What are the trade-offs (positive and negative)?

## 3. ADR Index
- [ADR-037 — Candidate evidence and inventory writer isolation (proposed)](adr_037_candidate_evidence_and_writers.md)
- [ADR-030 through ADR-036 — Draft records in their original candidate trees](../plans/architecture-v2/reconciliation/README.md)
- [ADR-029 — Stock entries and receipt sources](adr_029_stock_entries_and_receipt_sources.md)
- [ADR-028 — Checkout package and refund facts](adr_028_checkout_package_and_refund_facts.md)
- [ADR-027 — Store scope and posting history](adr_027_store_scope_and_posting_history.md)
- [ADR-026 — Backend domain boundaries](adr_026_backend_domain_boundaries.md)
- [ADR-025: Actor-private manual receiving drafts](adr_025_private_receiving_drafts.md)
- [ADR-024: Reviewed tenant product/package identifiers](adr_024_reviewed_product_packages.md)
- [ADR-001: Choice of Relational Database for Core Data](adr_001_relational_database_choice.md)
- [ADR-002: Token-Based Authentication Standard (JWT)](adr_002_authentication_standard.md)
- [ADR-003: Backend Framework Choice (Express vs NestJS)](adr_003_backend_framework_choice.md)
- [ADR-004: CRM Identity Resolution and Timeline Modeling](adr_004_crm_identity_resolution.md)
- [ADR-005: Phase 3 Technical Debt Assessment & Service Layer Standardization](adr_005_phase3_technical_debt.md)
- [ADR-006: SaaS Multi-Tenancy Architecture](adr_006_saas_multi_tenancy.md)
- [ADR-007: 開發環境全面遷移至 PostgreSQL](adr_007_postgresql_migration.md)
- [ADR-008: POS Standalone SPA Architecture](adr_008_pos_standalone_spa.md)
- [ADR-009: External Accounting System Adapter Pattern](adr_009_accounting_adapter.md)
- [ADR-010: Float → Decimal Migration for Monetary Fields](adr_010_float_to_decimal_migration.md)
- [ADR-011: Production Deployment Topology](adr_011_production_deployment.md)
- [ADR-012: Shared UI Library Boundary Decision](adr_012_shared_ui_library_decision.md)
- [ADR-013: Conditional Sales Stock Debit](adr_013_conditional_sales_stock_debit.md)
- [ADR-014: Eligible Sale Batch Posting and Durable Allocations](adr_014_sale_batch_posting.md)
- [ADR-015: Refund Registration Without Stock Receipt](adr_015_refund_without_stock_receipt.md)
- [ADR-016: Reviewed Product Master-Data Import](adr_016_reviewed_master_data_import.md)
- [ADR-017: Atomic Batch Receipts and Quantity Bypasses](adr_017_atomic_batch_receipts.md)
- [ADR-023: Local BLE Medicine Label Bridge](adr_023_local_ble_medicine_label_bridge.md)

- [CI reliability and conservative selection](ci-reliability-and-selection.md) — proposed immutable authenticated preflight and fail-closed required gates.
