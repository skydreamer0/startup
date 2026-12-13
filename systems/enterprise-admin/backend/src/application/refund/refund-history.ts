import { isDeepStrictEqual } from 'node:util';
import type { CheckoutCommand, RefundFact, Shift } from '@prisma/client';
import { decimalFromInteger, scaledInteger } from '../../kernel/common/exact-decimal.generated';
import { allocateAmount } from '../../kernel/money/amounts';
import { matchesPostedAmounts } from '../../kernel/money/posted-sale';
import { taipeiBusinessDay } from '../../lib/business-day';
import { allocationPolicy, CURRENCY, POLICY_VERSION } from '../../lib/test-finance-policy';
import { scopedCommandIdentity, type CommandScope, type CommandTransaction } from '../../platform/commands/unit-of-work';
import { refundBody, refundReceipt } from './refund.schema.generated';

export const refundKind = 'SALE_REFUND';

export function refundSource(tx: CommandTransaction, scope: CommandScope, orderId: string) {
  const where = { tenantId: scope.tenantId, storeId: scope.storeId };
  return tx.order.findFirst({ where: { ...where, id: orderId }, select: {
    id: true, businessDate: true, status: true, paymentStatus: true, totalAmount: true,
    discountAmount: true, financePolicyVersion: true,
    items: { where, select: { id: true, productId: true, quantity: true, netAmount: true,
      unitPrice: true, finalUnitPrice: true, discountRate: true, discountRateExact: true }, orderBy: { id: 'asc' } },
    payments: { where, select: { id: true, method: true, amount: true }, orderBy: { id: 'asc' } },
  } });
}

type Original = NonNullable<Awaited<ReturnType<typeof refundSource>>>;
type Receipt = Pick<CheckoutCommand, 'commandId' | 'actorId' | 'result' | 'payloadHash' | 'expectedRevision'
  | 'payloadVersion' | 'resultVersion' | 'status' | 'orderId' | 'completedAt'>;
const units = (value: { toFixed(): string }) => scaledInteger(value.toFixed(), 4);
const decimal = (value: bigint) => decimalFromInteger(value, 4);

export function shareForRefund(remaining: string, quantity: string, unitsLeft: bigint, version: string) {
  return allocateAmount({ currency: CURRENCY, amount: remaining }, [
    { id: 'requested', weight: quantity }, { id: 'remaining', weight: String(unitsLeft) },
  ], { ...allocationPolicy, version }).lines[0].amount;
}

// Rebuild from original prices, allocation, payments and posted monetary facts.
// A receipt and its lines advance the revision together. Neither a status flag
// nor an empty result set alone is evidence of the amount left to refund.
export function reconcileRefunds(scope: CommandScope, order: Original, commands: Receipt[], facts: RefundFact[],
  shifts: ReadonlyMap<string, Pick<Shift, 'staffId' | 'openedAt' | 'closedAt' | 'status'>>) {
  const { tenantId, storeId } = scope;
  const { id: orderId, financePolicyVersion: policyVersion } = order;
  if (!policyVersion || order.status !== 'completed' || !matchesPostedAmounts(order)) return null;
  const lines = new Map(order.items.map(item => [item.id, {
    productId: item.productId, quantity: item.quantity, left: units(item.netAmount!),
  }]));
  const payments = new Map(order.payments.map(payment => [payment.id, {
    method: payment.method, left: units(payment.amount),
  }]));
  const groups = new Map<string, RefundFact[]>();
  for (const fact of facts) {
    if (fact.tenantId !== tenantId || fact.storeId !== storeId || fact.orderId !== orderId) return null;
    const rows = groups.get(fact.commandId) ?? [];
    rows.push(fact);
    groups.set(fact.commandId, rows);
  }
  let revision = 0;
  let remaining = units(order.totalAmount);
  for (const command of commands) {
    const { commandId, actorId, expectedRevision, payloadVersion, resultVersion } = command;
    const rows = groups.get(commandId);
    if (!rows?.length || !actorId || command.status !== 'SUCCEEDED' || !command.completedAt || command.orderId !== null
        || payloadVersion !== 2 || resultVersion !== 2 || expectedRevision !== revision) return null;
    groups.delete(commandId);
    const saved = refundReceipt.safeParse(command.result);
    if (!saved.success) return null;
    const full = !!saved.data.lines;
    const first = rows[0];
    const { paymentId, shiftId, reason, occurredAt, method } = first;
    const businessDate = taipeiBusinessDay(occurredAt).date;
    const payment = payments.get(paymentId);
    const shift = shiftId && shifts.get(shiftId);
    if (!payment || payment.method !== method || !shift || shift.staffId !== actorId
        || occurredAt < shift.openedAt || (shift.closedAt && occurredAt > shift.closedAt)
        || (shift.closedAt ? shift.status !== 'CLOSED' : shift.status !== 'OPEN')) return null;
    if (full ? policyVersion === POLICY_VERSION || payments.size !== 1 : rows.length !== 1) return null;
    // The original whole-order writer visits all funded lines in id order.
    const funded = full ? [...lines].filter(([, line]) => line.left > 0n) : [];
    if (full && funded.length !== rows.length) return null;
    let total = 0n;
    const receipts = [];
    for (const [index, row] of rows.entries()) {
      const { orderItemId, quantity } = row;
      const line = lines.get(orderItemId);
      if (!line || row.actorId !== actorId || row.paymentId !== paymentId || row.shiftId !== shiftId
          || row.method !== method || row.currency !== CURRENCY || row.policyVersion !== policyVersion
          || row.reason !== reason || row.occurredAt.getTime() !== occurredAt.getTime()
          || row.businessDate.toISOString() !== businessDate + 'T00:00:00.000Z'
          || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > line.quantity) return null;
      const amount = units(row.amount);
      if (amount <= 0n || amount > line.left) return null;
      if (full ? funded[index][0] !== orderItemId || quantity !== line.quantity || amount !== line.left
        : shareForRefund(decimal(line.left), String(quantity), BigInt(line.quantity - quantity), policyVersion) !== decimal(amount)) {
        return null;
      }
      line.left -= amount;
      line.quantity -= quantity;
      total += amount;
      receipts.push({ refundId: row.id, orderItemId, amount: decimal(amount), quantity: String(quantity) });
    }
    if (total > payment.left || total > remaining || (full && total !== remaining)) return null;
    remaining -= total;
    payment.left -= total;
    revision += rows.length;
    const { refundId, orderItemId, quantity } = receipts[0];
    const amount = decimal(total);
    const submitted = refundBody.safeParse({ commandId, expectedRevision, payloadVersion, orderId, orderItemId,
      paymentId, amount, quantity, reason, policyVersion, ...(full ? { wholeOrder: true } : {}) });
    if (!submitted.success || submitted.data.reason !== reason) return null;
    const { commandId: _id, expectedRevision: _revision, payloadVersion: _version, ...payload } = submitted.data;
    const identity = scopedCommandIdentity({ scope: { tenantId, storeId, actorId }, commandId, kind: refundKind,
      expectedRevision, payloadVersion, resultVersion, payload });
    if (identity.payloadHash !== command.payloadHash || !isDeepStrictEqual(command.result, {
      refundId, shiftId, orderId, orderItemId, paymentId, amount, quantity, method, currency: CURRENCY,
      remainingAmount: decimal(remaining), revision, policyVersion, occurredAt: occurredAt.toISOString(), businessDate,
      ...(full ? { lines: receipts } : {}),
    })) return null;
  }
  const status = !revision ? 'paid' : remaining === 0n ? 'refunded' : 'partially_refunded';
  if (groups.size || revision !== facts.length || status !== order.paymentStatus) return null;
  return { orderId, revision, policyVersion, currency: CURRENCY, remainingAmount: decimal(remaining),
    lines: [...lines].map(([orderItemId, line]) => ({ orderItemId, productId: line.productId,
      remainingQuantity: String(line.quantity), remainingAmount: decimal(line.left) })),
    payments: [...payments].map(([paymentId, payment]) => ({ paymentId, method: payment.method,
      remainingAmount: decimal(payment.left) })),
  };
}

export async function refundHistory(tx: CommandTransaction, scope: CommandScope, order: Original) {
  const where = { tenantId: scope.tenantId, storeId: scope.storeId };
  // The v2 writer records the order inside result JSON. Looking up only the
  // surviving fact IDs would silently miss a partially restored command.
  const commands = await tx.checkoutCommand.findMany({
    where: { ...where, kind: refundKind, result: { path: ['orderId'], equals: order.id } },
    select: { commandId: true, actorId: true, result: true, payloadHash: true, expectedRevision: true,
      payloadVersion: true, resultVersion: true, status: true, orderId: true, completedAt: true },
    orderBy: { expectedRevision: 'asc' },
  });
  const facts = await tx.refundFact.findMany({ where: { ...where, OR: [
    { orderId: order.id }, { commandId: { in: commands.map(row => row.commandId) } },
  ] }, orderBy: { orderItemId: 'asc' } });
  const ids = [...new Set(facts.flatMap(fact => fact.shiftId ? [fact.shiftId] : []))];
  const shifts = ids.length ? await tx.shift.findMany({ where: { ...where, id: { in: ids } },
    select: { id: true, staffId: true, openedAt: true, closedAt: true, status: true } }) : [];
  const balances = reconcileRefunds(scope, order, commands, facts, new Map(shifts.map(row => [row.id, row])));
  return balances ? { balances, commands } : null;
}
