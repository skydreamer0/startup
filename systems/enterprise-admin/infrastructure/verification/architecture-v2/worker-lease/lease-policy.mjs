// AR-13 preparation only: caller must obtain now from PostgreSQL and perform
// the ownership predicate and mutation atomically. This is not a DB lease.
const id = value => typeof value === 'string' && value.trim().length > 0;
const positive = value => Number.isSafeInteger(value) && value > 0;

export function mayFinalize(lease, claim, dbNowMs) {
  return Boolean(lease && claim && positive(dbNowMs) &&
    lease.state === 'running' && id(lease.tenantId) && id(lease.jobId) &&
    id(lease.owner) && positive(lease.fence) && positive(lease.expiresAtMs) &&
    lease.tenantId === claim.tenantId && lease.jobId === claim.jobId &&
    lease.owner === claim.owner && lease.fence === claim.fence &&
    dbNowMs < lease.expiresAtMs);
}

// Attempts count claims, including the initial execution. Never automatically
// retry a possibly committed external operation, even before the attempt limit.
export function failureDisposition({attempt, maxAttempts, outcome}) {
  if (!positive(attempt) || !positive(maxAttempts) || attempt > maxAttempts)
    throw new Error('invalid attempt budget');
  switch (outcome) {
    case 'confirmed_no_effect': return attempt === maxAttempts ? 'dead_letter' : 'retry';
    case 'unknown':
    case 'confirmed_effect': return 'reconcile_hold';
    default: throw new Error('invalid outcome');
  }
}
