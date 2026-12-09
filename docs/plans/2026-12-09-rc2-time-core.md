# RC.2 Time Core gap audit

Baseline: master `535e64b2703ff50d46bb77bc79241201bcb41ab6`. #286, #295 and
#296 remain the authority for Taipei close, reporting and expiry. The existing
RC.2 installer and database are out of scope.

## Acceptance and boundaries

- Document which value is a calendar date, UTC instant or Taipei accounting day.
  Reuse the existing time utilities and column inventory as authorities.
- Inspect raw SQL defaults, transaction clock reads, historic daily settlement,
  CSV/XLSX, receiving and browser date conversion. Pin a reproducible test to
  any proposed behavior change; do not reinterpret history or change schema.
- Extend, do not fork, the real PostgreSQL matrix. Exercise all nine
  Node/PostgreSQL timezone pairs with isolated synthetic data and application
  session checks. Record existing versus newly covered cases, nonruns and
  rollback. Keep the expiry policy (unavailable on expiry day) unchanged.
- Scope production changes to the smallest independently verified correction.
  No new API, deployment, migration, normalization of stored dates, or live data.
