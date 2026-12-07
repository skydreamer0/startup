import { Prisma } from '@prisma/client';
import { AppError } from './errors';

type Reader = {refundFact:{
  findFirst(query:{where:{tenantId:string;storeId:string;shiftId:null;occurredAt:{gte:Date;lte?:Date}};select:{id:true}}): PromiseLike<{id:string}|null>;
  groupBy(query:{by:['method','commandId'];where:{tenantId:string;storeId:string;shiftId:string};_sum:{amount:true}}):PromiseLike<{method:string;commandId:string;_sum:{amount:Prisma.Decimal|null}}[]>;
}};
type Period = { id: string; storeId: string; openedAt: Date; closedAt: Date | null };

// Use the same paid cohort in both till readers (including non-completed paid orders).
export const paidShiftOrders: Prisma.OrderWhereInput = {
  OR: [{ status: 'refunded' }, { paymentStatus: 'paid' },
    { status: 'completed', paymentStatus: { in: ['partially_refunded', 'refunded'] } }],
};

export function netTenders(gross: Record<string, number>, refunds: ReadonlyMap<string, Prisma.Decimal>) {
  return Object.fromEntries(Array.from(new Set([...Object.keys(gross), ...refunds.keys()]), method => [
    method, new Prisma.Decimal(Object.prototype.hasOwnProperty.call(gross, method) ? gross[method] : 0).minus(refunds.get(method) ?? 0).toNumber(),
  ])) as Record<string, number>;
}

// Legacy status-only refunds never recorded the payout tender, amount, or shift.
// Refuse reconciliation instead of inventing a cash debit or counting them as paid.
export function rejectLegacyRefunds(orders: readonly { status: string }[]) {
  if (orders.some(order => order.status === 'refunded')) {
    throw new AppError(409, '舊單只有退款狀態，無法確認實際退回的款項及班別', 'UNRECONCILED_LEGACY_REFUND');
  }
}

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
  const facts = await tx.refundFact.groupBy({ by: ['method','commandId'], where: { ...where, shiftId: shift.id },
    _sum: { amount: true } });
  const byMethod = new Map<string, Prisma.Decimal>();
  let total = new Prisma.Decimal(0);
  const commands = new Set<string>();
  for (const row of facts) {
    const method = group(row.method), amount = row._sum.amount!;
    byMethod.set(method, (byMethod.get(method) ?? new Prisma.Decimal(0)).plus(amount));
    total = total.plus(amount);
    commands.add(row.commandId);
  }
  return { count: commands.size, total, byMethod };
}
