import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { scopedCommandIdentity } from '../../../platform/commands/unit-of-work';
import { reconcileRefunds, refundKind } from '../refund-history';

const scope = { tenantId: randomUUID(), storeId: randomUUID(), actorId: randomUUID() };
const orderId = randomUUID(), paymentId = randomUUID(), shiftId = randomUUID();
const ids = [randomUUID(), randomUUID()].sort();
const decimal = (v: string) => new Prisma.Decimal(v);
const policyVersion = 'RC1:' + randomUUID();
const method = 'CASH', currency = 'TWD', reason = '合成原路退款';
const drawer = { staffId: scope.actorId, openedAt: new Date('2026-01-31T15:30:00.000Z'),
  closedAt: new Date('2026-01-31T17:00:00.000Z'), status: 'CLOSED' };
const shifts = new Map([[shiftId, drawer]]);
const order = {
  id: orderId, financePolicyVersion: policyVersion, status: 'completed', paymentStatus: 'refunded',
  businessDate: new Date('2026-01-31'), totalAmount: decimal('60'), discountAmount: decimal('0'),
  payments: [{ id: paymentId, amount: decimal('60'), method }],
  items: ids.map((id, i) => ({ id, productId: randomUUID(), quantity: 2 - i, unitPrice: decimal('20'),
    finalUnitPrice: decimal('20'), discountRate: 0, discountRateExact: decimal('0'), netAmount: decimal(i ? '20' : '40') })),
};

function step(expectedRevision: number, full: boolean) {
  const commandId = randomUUID(), occurredAt = new Date('2026-01-31T16:00:00.000Z');
  const lines = (full ? ids : ids.slice(0, 1)).map(orderItemId => ({
    orderItemId, quantity: '1', amount: '20', refundId: randomUUID(),
  }));
  const facts = lines.map(line => ({ ...scope, commandId, orderId, paymentId, shiftId, id: line.refundId,
    orderItemId: line.orderItemId, reason, amount: decimal(line.amount), quantity: 1, policyVersion, method,
    currency, occurredAt, businessDate: new Date('2026-02-01') }));
  const payload = { orderId, paymentId, orderItemId: ids[0], reason, policyVersion, quantity: '1',
    amount: full ? '40' : '20', ...(full ? { wholeOrder: true } : {}) };
  const identity = scopedCommandIdentity({ scope, commandId, kind: refundKind, payloadVersion: 2,
    resultVersion: 2, expectedRevision, payload });
  const result = { ...lines[0], amount: payload.amount, ...(full ? { lines } : {}), orderId, paymentId,
    shiftId, policyVersion, method, currency, occurredAt: occurredAt.toISOString(), businessDate: '2026-02-01',
    revision: expectedRevision + facts.length, remainingAmount: full ? '0' : '40' };
  return { facts, command: { ...identity, result, status: 'SUCCEEDED' as const, orderId: null, completedAt: occurredAt } };
}

describe('original refund proof', () => {
  const a = step(0, false), b = step(1, true);
  const first = { ...order, paymentStatus: 'partially_refunded' };
  const commands = [a.command, b.command], facts = [...a.facts, ...b.facts];
  it('uses command revisions across a month boundary, not wall-clock or query order', () => {
    expect(reconcileRefunds(scope, { ...order, paymentStatus: 'paid' }, [], [], shifts))
      .toMatchObject({ revision: 0, remainingAmount: '60' });
    expect(reconcileRefunds(scope, first, [a.command], a.facts, shifts))
      .toMatchObject({ revision: 1, remainingAmount: '40', lines: [
        { remainingQuantity: '1', remainingAmount: '20' }, { remainingQuantity: '1', remainingAmount: '20' },
      ] });
    expect(reconcileRefunds(scope, order, commands, [...b.facts, ...a.facts], shifts))
      .toMatchObject({ revision: 3, remainingAmount: '0', payments: [{ remainingAmount: '0' }] });
  });
  it('refuses flags with no matching evidence, missing rows and disconnected whole-order commands', () => {
    for (const paymentStatus of ['refunded', 'partially_refunded']) {
      expect(reconcileRefunds(scope, { ...order, paymentStatus }, [], [], shifts)).toBeNull();
    }
    for (const paymentStatus of ['paid', 'refunded']) {
      expect(reconcileRefunds(scope, { ...order, paymentStatus }, [a.command], a.facts, shifts)).toBeNull();
    }
    expect(reconcileRefunds(scope, first, commands, facts, shifts)).toBeNull();
    expect(reconcileRefunds(scope, first, commands, a.facts, shifts)).toBeNull();
    expect(reconcileRefunds(scope, order, commands, facts.slice(0, 2), shifts)).toBeNull();
    expect(reconcileRefunds(scope, order, [b.command], facts, shifts)).toBeNull();
    for (const change of [
      { staffId: randomUUID() }, { openedAt: new Date('2026-01-31T16:00:00.001Z') },
      { closedAt: new Date('2026-01-31T15:59:59.999Z') }, { status: 'OPEN' }, { closedAt: null },
    ]) {
      expect(reconcileRefunds(scope, order, commands, facts, new Map([[shiftId, { ...drawer, ...change }]]))).toBeNull();
    }
    const endpoint = a.facts[0].occurredAt;
    const equal = new Map([[shiftId, { ...drawer, openedAt: endpoint, closedAt: endpoint }]]);
    expect(reconcileRefunds(scope, order, commands, facts, equal)).toMatchObject({ revision: 3 });
  });
  it('requires both the saved payload and all original facts to match the receipt', () => {
    for (const change of [
      { actorId: randomUUID() }, { paymentId: randomUUID() }, { reason: '另一筆' }, { method: 'CARD' },
      { commandId: randomUUID() }, { amount: decimal('19.9999') }, { quantity: 2 }, { businessDate: order.businessDate },
    ]) {
      expect(reconcileRefunds(scope, first, [a.command], [{ ...a.facts[0], ...change }], shifts)).toBeNull();
    }
    for (const change of [
      { payloadHash: '0'.repeat(64) }, { expectedRevision: 1 }, { orderId }, { actorId: randomUUID() },
      { result: { ...a.command.result, remainingAmount: '39.9999' } }, { result: { ...a.command.result, cost: 'private' } },
    ]) {
      expect(reconcileRefunds(scope, first, [{ ...a.command, ...change }], a.facts, shifts)).toBeNull();
    }
  });
});
