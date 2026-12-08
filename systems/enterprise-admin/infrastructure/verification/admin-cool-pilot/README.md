# Admin cool operations pilot

Base: `b517d4361c9ae599496891abe40cfcd2bfb9ed77`. This is an isolated draft; it does not release RC.1 or authorize store use. Only synthetic data may be used for evidence.

## Engineering survey

The product reader already has a tenant-scoped, permission-gated paginated endpoint and URL-based page/filter/batch navigation. The pilot adds a bounded SKU/name predicate to that endpoint before count and pagination, preserves the query in navigation, and keeps the existing mutations. The daily reader uses server day totals and close state; the ledger remains a read-only, horizontally scrollable table within its own named focusable region. The batch entry is now adjacent to product identity and its existing stock warning. These are presentation and reader changes, not a claim of sellable batch availability or settled accounting.

Builds and focused tests are useful implementation checks; they do not prove a browser journey, PostgreSQL collation/escaping, authorization or store readiness. See the PR for exact-head CI and test results. Authenticated same-build browser captures at 390, 768, 1024, 1440 and 1920, keyboard and focus checks, synthetic PostgreSQL with role/tenant denial and literal search, and a measured before/after task comparison are **NOT RUN** until their artifacts are attached. Actual iPad/Safari, Windows, physical devices and store use are also **NOT RUN**.

## Proposed rollout, subject to evidence and approval

1. Complete same-build synthetic API/database and browser evidence for this pilot, including long names, error/empty/denied states, interrupted reads, filter persistence and narrow-window ledger access. Independently review the exact commit and screenshots.
2. Compare measured task steps and readability against the existing baseline; revise rather than treating a screenshot as usability acceptance. Validate keyboard, 200% zoom and physical touch on target devices separately.
3. Apply the shared visual language page by page to other Admin readers, preserving their distinct role and data contracts. Roll back any page independently; do not infer POS, receiving or payment acceptance from this pilot.
4. Trial operational journeys only after the existing product, security, policy and device gates pass. Release and production decisions remain with the existing owners and RC process.
