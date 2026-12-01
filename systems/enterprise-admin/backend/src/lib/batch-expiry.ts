import { taipeiBusinessDay } from './business-day';

/** The pharmacy's confirmed calendar policy: unusable on the expiry day.
 * Datetimes are interpreted as calendar dates in Asia/Taipei, independent of
 * the server's timezone. Unknown / month-only dates are not inferred here.
 */
export function saleExpiryCutoff(now = new Date()) {
  return taipeiBusinessDay(now).end;
}

/** Shared selection predicate. Posting rechecks expiry and balance after locking. */
export function eligibleSaleBatch(now = new Date()) {
  return { status: 'RELEASED' as const, quantity: { gt: 0 }, expiryDate: { gte: saleExpiryCutoff(now) } };
}
