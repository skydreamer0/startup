import { AppError } from './errors';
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

// FEFO rows remain locked until commit, but time can advance while waiting
// for an order number, another line, the customer's aggregate or a role read.
// Only fresh writes pass through here. Saved commands retain their original day.
export function assertSaleWindow(
  lines: readonly { allocations: readonly { expiryDateAtSale: Date }[] }[],
  now: Date, numberedDay?: string,
) {
  const current = taipeiBusinessDay(now);
  if (numberedDay !== undefined && numberedDay !== current.date) {
    throw new AppError(409, '營業日已切換，請重新確認', 'SHIFT_CROSSED_MIDNIGHT');
  }
  if (lines.some(line => line.allocations.some(row => !(row.expiryDateAtSale >= current.end)))) {
    throw new AppError(409, '等待期間批次已到期，請重新確認', 'SALE_BATCH_EXPIRED');
  }
}
