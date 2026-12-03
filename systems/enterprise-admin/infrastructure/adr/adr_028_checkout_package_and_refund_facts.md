# ADR-028 — Versioned package sales and tender-linked refunds

## Decision

Use the existing checkout transaction for packaged and loose stock units. A v2 package intention adds the chosen revision and whole pack count to each applicable quantity line and to its hash. The server validates the conversion while it holds the product and revision locks. The saved line carries the approved unit and conversion. Both checkout versions share the same unique command key. Recovery selects the matching payload version and v2 operator scope. Completed commands can be replayed after a revision retires.

A monetary refund refers to one original line and payment. Its immutable fact carries the actual cashier shift, currency, original tender and posting date. The unit-of-work commits the fact and command result together. A physical return has a separate authorization and stock posting. A legacy refund status without attributable payment facts requires reconciliation.

Under TEST_ONLY_V1, a new split tender is rejected before business writes. Unprofiled v1 transactions and saved receipts retain their existing behavior. Multi-tender reimbursement policy is pending. The PostgreSQL regression covers cross-shift cash, card, contention, rollback, frozen v1 receipts and versioned package recovery. [Issue #188](https://github.com/skydreamer0/startup/issues/188)
