# ADR-028 — Versioned package sales and tender-linked refunds

## Decision

Use the existing checkout transaction for packaged and loose stock units. A v2 package intention adds the chosen revision and whole pack count to each applicable quantity line and to its hash. The server validates the conversion while it holds the product and revision locks. The saved line carries the approved unit and conversion. Both checkout versions share the same unique command key. Recovery selects the matching payload version and v2 operator scope. Completed commands can be replayed after a revision retires.

A monetary refund refers to one original line and payment. Its immutable fact carries the actual cashier shift, currency, original tender and posting date. The unit-of-work commits the fact and command result together. A physical return has a separate authorization and stock posting. A legacy refund status without attributable payment facts requires reconciliation.

Under TEST_ONLY_V1, a new split tender is rejected before business writes. Unprofiled v1 transactions and saved receipts retain their existing behavior. Multi-tender reimbursement policy is pending. The PostgreSQL regression covers cross-shift cash, card, contention, rollback, frozen v1 receipts and versioned package recovery. [Issue #188](https://github.com/skydreamer0/startup/issues/188)

## Phase 2 recovery candidate

A confirmed ordinary or package receipt may belong to the older split-payment dialog. That dialog persisted its exact JavaScript numbers. Compare those original requests at the four-place PostgreSQL posting scale, independently for every tender. Retain the original payload and digest. Do not round the stored receipt, create a replacement command, or allow new split tenders under a policy which rejects them.

Lock the original order for refund selection and posting. Reconcile its original net line allocation, payments, lifetime refund facts, corresponding command results and payment status before exposing another refundable amount. Each partial refund advances one revision. An eligible single-tender whole-order refund advances by the number of funded lines, in their original ID order. Each fact belongs to the original item, payment, store and operator, and must fall inside that operator's recorded shift. The refund date is the Taipei business day of that payment reversal, which may be later than the sale day. Use the original allocation policy and exact decimal amounts regardless of current catalog data.

Lookups, retries and read-only recovery verify the same facts and payload digest. A missing or contradictory history blocks new registration with `REFUND_SOURCE_UNSUPPORTED`. If the original result cannot be confirmed, the normal lookup returns `UNKNOWN` and an identical POST returns `503 COMMAND_UNKNOWN`. A verified key reused for a different intent still returns a conflict. An authorization failure takes precedence. Keep the original key for reconciliation. No lookup fixes records, initiates a payment-provider action or posts a stock return.

These checks can detect a missing command or missing fact when another reference survives. They cannot reconstruct data if every reference and the status marker have been erased together. Recovery rehearsal and independent reconciliation remain necessary before enabling a writer. D01–D09 remain undecided.
