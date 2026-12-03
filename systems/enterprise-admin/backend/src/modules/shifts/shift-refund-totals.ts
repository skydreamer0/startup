import { Prisma } from '@prisma/client';
import { AppError } from '../../lib/errors';

type Reader = Pick<typeof import('../../lib/prisma').prisma, 'refundFact'>;
type Period = { id: string; storeId: string; openedAt: Date; closedAt: Date | null };

/** Use the payout shift from the immutable refund, not the sale's shift/date.
 * Older facts with no drawer attribution must not silently produce an exact balance.
 * The period is only used to flag uncertainty, never to assign money to a drawer. */
export async function shiftRefundTotals(tx: Reader, tenantId: string, shift: Period,
  group: (method: string) => string = method => method) {
  const where = { tenantId, storeId: shift.storeId };
  const unknown = await tx.refundFact.findFirst({ where: {
    ...where, shiftId: null, occurredAt: { gte: shift.openedAt, ...(shift.closedAt ? { lte: shift.closedAt } : {}) },
  }, select: { id: true } });
  if (unknown) throw new AppError(409, '此時段有未歸班退款，請核對門店日結', 'UNATTRIBUTED_REFUND');
  const facts = await tx.refundFact.groupBy({ by: ['method'], where: { ...where, shiftId: shift.id },
    _sum: { amount: true }, _count: { _all: true } });
  const byMethod = new Map<string, Prisma.Decimal>();
  let total = new Prisma.Decimal(0), count = 0;
  for (const row of facts) {
    const method = group(row.method), amount = row._sum.amount!;
    byMethod.set(method, (byMethod.get(method) ?? new Prisma.Decimal(0)).plus(amount));
    total = total.plus(amount);
    count += row._count._all;
  }
  return { count, total, byMethod };
}
