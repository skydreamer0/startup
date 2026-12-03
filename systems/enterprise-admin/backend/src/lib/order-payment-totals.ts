import { Prisma } from '@prisma/client';
import { AppError } from './errors';

type Amount = Prisma.Decimal | number | string;
interface PaymentOrder {
  totalAmount: Amount;
  payments: readonly { method: string; amount: Amount }[];
}

/** Drawer reports require actual payment rows. An order total (or primary method)
 * is not evidence of a tender, even on an old single-method-looking order. */
export function aggregateOrderPayments(
  orders: readonly PaymentOrder[],
  paymentGroup: (method: string) => string = (method) => method,
) {
  const byMethod = new Map<string, Prisma.Decimal>();
  let totalSales = new Prisma.Decimal(0);
  for (const order of orders) {
    totalSales = totalSales.plus(order.totalAmount);
    const recorded = order.payments.reduce((sum, payment) => sum.plus(payment.amount), new Prisma.Decimal(0));
    if (!order.payments.length || !recorded.equals(order.totalAmount) || order.payments.some(p => !p.method.trim())) {
      throw new AppError(409, '付款事實不完整，無法確認各付款方式的金額', 'UNRECONCILED_PAYMENT');
    }
    for (const payment of order.payments) {
      const group = paymentGroup(payment.method);
      byMethod.set(group, (byMethod.get(group) ?? new Prisma.Decimal(0)).plus(payment.amount));
    }
  }
  // Group persisted decimal facts before the existing numeric API boundary.
  // No quantization, residual allocation or writer-policy change is performed.
  const paymentBreakdown = Object.fromEntries(
    Array.from(byMethod, ([method, amount]): [string, number] => [method, amount.toNumber()]),
  );
  return { totalSales: totalSales.toNumber(), paymentBreakdown };
}
