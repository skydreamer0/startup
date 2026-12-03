import { addExactDecimals } from '../../kernel/common/exact-decimal.generated';
import { allocateAmount, remainingAfterRefund } from '../../kernel/money/amounts';
import { systemClock, taipeiBusinessDay, type Clock } from '../../lib/business-day';
import { AppError } from '../../lib/errors';
import { allocationPolicy, CURRENCY, POLICY_VERSION, testFinanceEnabled } from '../../lib/test-finance-policy';
import { requireCapability } from '../../platform/access/capabilities';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { executeScopedCommand, readScopedCommand, type CommandScope, type CommandTransaction } from '../../platform/commands/unit-of-work';
import { refundBody, refundReceipt, type RefundRequest } from './refund.schema.generated';

const kind = 'SALE_REFUND';
const capability = ['manage:pos', 'register:refund'] as const;
const money = (amount: string) => ({ currency: CURRENCY, amount });

function requireFinanceProfile() {
  if (!testFinanceEnabled()) throw new AppError(403, '此環境未啟用退款測試政策', 'FINANCE_PROFILE_DISABLED');
}

function remaining(original: string, refunded: string, requested = '0') {
  try {
    return remainingAfterRefund(money(original), money(refunded), money(requested)).amount;
  } catch {
    throw new AppError(409, '金額超過可退款額，請重新查詢', 'REFUND_AMOUNT_EXCEEDED');
  }
}

async function balances(tx: CommandTransaction, scope: CommandScope, orderId: string) {
  const { tenantId, storeId } = scope;
  // All refunds of an order serialize, including those on different lines/payments.
  const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM orders
    WHERE id = ${orderId} AND tenant_id = ${tenantId} AND store_id = ${storeId} FOR UPDATE`;
  if (!locked.length) throw new AppError(404, '找不到訂單');
  const where = { tenantId, storeId };
  const order = await tx.order.findFirstOrThrow({ where: { ...where, id: orderId }, select: {
    status: true, paymentStatus: true, totalAmount: true, financePolicyVersion: true,
    items: { where, select: { id: true, productId: true, quantity: true, netAmount: true }, orderBy: { id: 'asc' } },
    payments: { where, select: { id: true, method: true, amount: true }, orderBy: { id: 'asc' } },
  } });
  if (order.financePolicyVersion !== POLICY_VERSION || order.items.some(i => i.netAmount === null)) {
    throw new AppError(409, '缺少已過帳的退款政策或明細金額', 'REFUND_POLICY_UNAVAILABLE');
  }
  if (order.status !== 'completed' || !['paid', 'partially_refunded', 'refunded'].includes(order.paymentStatus)) {
    throw new AppError(409, '此交易狀態無法登記退款', 'REFUND_INELIGIBLE');
  }
  const facts = await tx.refundFact.findMany({ where: { ...where, orderId },
    select: { orderItemId: true, paymentId: true, quantity: true, amount: true } });
  const lineUsage = new Map<string, { amount: string; quantity: number }>();
  const paymentUsage = new Map<string, string>();
  let totalRefunded = '0';
  for (const fact of facts) {
    const amount = fact.amount.toFixed();
    const line = lineUsage.get(fact.orderItemId) ?? { amount: '0', quantity: 0 };
    lineUsage.set(fact.orderItemId, { amount: addExactDecimals(line.amount, amount), quantity: line.quantity + fact.quantity });
    paymentUsage.set(fact.paymentId, addExactDecimals(paymentUsage.get(fact.paymentId) ?? '0', amount));
    totalRefunded = addExactDecimals(totalRefunded, amount);
  }
  return { orderId, revision: facts.length, currency: CURRENCY, policyVersion: POLICY_VERSION,
    remainingAmount: remaining(order.totalAmount.toFixed(), totalRefunded),
    lines: order.items.map(item => {
      const prior = lineUsage.get(item.id);
      return { orderItemId: item.id, productId: item.productId, remainingQuantity: String(item.quantity - (prior?.quantity ?? 0)),
        remainingAmount: remaining(item.netAmount!.toFixed(), prior?.amount ?? '0') };
    }),
    payments: order.payments.map(payment => ({ paymentId: payment.id, method: payment.method,
      remainingAmount: remaining(payment.amount.toFixed(), paymentUsage.get(payment.id) ?? '0') })),
  };
}

export function refundOptions(scope: CommandScope, orderId: string) {
  requireFinanceProfile();
  return withScopedTransaction(scope, async tx => {
    for (const permission of capability) await requireCapability(tx, scope, permission);
    return balances(tx, scope, orderId);
  });
}

export function refundResult(scope: CommandScope, commandId: string) {
  return readScopedCommand(scope, kind, commandId, capability);
}

export function postRefund(scope: CommandScope, input: RefundRequest, clock: Clock = systemClock) {
  const request = refundBody.parse(input);
  const { commandId, expectedRevision, payloadVersion, ...payload } = request;
  return executeScopedCommand({ scope, kind, capability, commandId, expectedRevision, payloadVersion, resultVersion: 2, payload }, async tx => {
    requireFinanceProfile();
    const { orderId, orderItemId, paymentId, amount, quantity, policyVersion, reason } = payload;
    const options = await balances(tx, scope, orderId);
    if (options.revision !== expectedRevision) throw new AppError(409, '退款紀錄已變更', 'STALE_REVISION');
    const item = options.lines.find(i => i.orderItemId === orderItemId);
    const payment = options.payments.find(p => p.paymentId === paymentId);
    if (!item || !payment) throw new AppError(409, '指定的明細或付款不屬於原單', 'REFUND_SOURCE_MISMATCH');
    const unitsLeft = BigInt(item.remainingQuantity) - BigInt(quantity);
    if (unitsLeft < 0n) throw new AppError(409, '數量超過可退款數量', 'REFUND_QUANTITY_EXCEEDED');
    const shares = allocateAmount(money(item.remainingAmount), [
      { id: 'requested', weight: quantity }, { id: 'remaining', weight: String(unitsLeft) },
    ], allocationPolicy);
    if (shares.lines[0].amount !== amount) throw new AppError(409, '退款金額與所選數量的分攤不符', 'REFUND_ALLOCATION_MISMATCH');
    remaining(payment.remainingAmount, '0', amount);
    const remainingAmount = remaining(options.remainingAmount, '0', amount);
    // A closed or ambiguous cashier shift cannot identify the drawer for this local refund.
    const shifts = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM shifts
      WHERE tenant_id = ${scope.tenantId} AND store_id = ${scope.storeId}
        AND staff_id = ${scope.actorId} AND status = 'OPEN' ORDER BY id LIMIT 2 FOR SHARE`;
    if (shifts.length !== 1) throw new AppError(409, '收銀員需有唯一的當班紀錄', 'REFUND_SHIFT_REQUIRED');
    const shiftId = shifts[0].id;
    const occurredAt = clock();
    const businessDate = taipeiBusinessDay(occurredAt).date;
    const fact = await tx.refundFact.create({ data: {
      ...scope, shiftId, orderId, orderItemId, paymentId, commandId, amount, quantity: Number(quantity), method: payment.method,
      policyVersion, currency: CURRENCY, reason, occurredAt, businessDate: new Date(businessDate + 'T00:00:00.000Z'),
    } });
    await tx.order.updateMany({ where: { id: orderId, tenantId: scope.tenantId, storeId: scope.storeId },
      data: { paymentStatus: remainingAmount === '0' ? 'refunded' : 'partially_refunded' } });
    return refundReceipt.parse({ refundId: fact.id, shiftId, orderId, orderItemId, paymentId, amount, quantity, method: payment.method, currency: CURRENCY,
      remainingAmount, revision: expectedRevision + 1, policyVersion, occurredAt: occurredAt.toISOString(), businessDate });
  });
}
