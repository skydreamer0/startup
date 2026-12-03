import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { aggregateOrderPayments } from '../order-payment-totals';

const split = {
  status: 'completed', totalAmount: '100', paymentMethod: 'CASH',
  payments: [{ method: 'CASH', amount: '60' }, { method: 'CARD', amount: '40' }],
};

describe('persisted order-payment aggregation', () => {
  it('counts order totals once and uses split rows regardless of primary method or row order', () => {
    const expected = { totalSales: 100, paymentBreakdown: { CASH: 60, CARD: 40 } };
    expect(aggregateOrderPayments([split])).toEqual(expected);
    expect(aggregateOrderPayments([{ ...split, payments: [...split.payments].reverse() }])).toEqual(expected);
  });
  it('adds repeated methods and keeps every stored method without reallocation', () => {
    expect(aggregateOrderPayments([{ ...split, payments: [
      { method: 'CASH', amount: '10' }, { method: 'CASH', amount: '20' },
      { method: 'CARD', amount: '25' }, { method: 'LINE_PAY', amount: '15' },
      { method: 'TRANSFER', amount: '20' }, { method: 'OTHER', amount: '10' },
    ] }])).toEqual({ totalSales: 100, paymentBreakdown: { CASH: 30, CARD: 25, LINE_PAY: 15, TRANSFER: 20, OTHER: 10 } });
  });
  it('refuses missing or inconsistent rows rather than inferring primary tender', () => {
    for (const payments of [[], [{ method: 'CARD', amount: '0' }], [{ method: '', amount: '100' }]]) {
      expect(() => aggregateOrderPayments([{ ...split, payments }])).toThrow(/付款事實不完整/);
    }
  });
  it.each(['refunded', 'pending', 'paid', 'shipped', 'cancelled'])('classifies %s by actual tender rows, never by status', status => {
    const order = { ...split, status };
    expect(aggregateOrderPayments([order]))
      .toEqual({ totalSales: 100, paymentBreakdown: { CASH: 60, CARD: 40 } });
  });
  it('supports an empty cohort and does not mutate the facts', () => {
    expect(aggregateOrderPayments([])).toEqual({ totalSales: 0, paymentBreakdown: {} });
    const before = JSON.stringify(split);
    aggregateOrderPayments([split]);
    expect(JSON.stringify(split)).toBe(before);
  });
  it('treats unusual stored methods as data, not inherited object properties', () => {
    const result = aggregateOrderPayments([{ ...split, payments: [{ method: '__proto__', amount: '100' }] }]);
    expect(Object.entries(result.paymentBreakdown)).toEqual([['__proto__', 100]]);
  });
  it('adds stored Decimal 0.1 and 0.2 in the same method without binary intermediate drift', () => {
    const result = aggregateOrderPayments([{
      ...split, totalAmount: new Prisma.Decimal('0.3'),
      payments: [{ method: 'CASH', amount: new Prisma.Decimal('0.1') }, { method: 'CASH', amount: new Prisma.Decimal('0.2') }],
    }]);
    expect(result).toEqual({ totalSales: 0.3, paymentBreakdown: { CASH: 0.3 } });
  });

  it('aggregates order totals and repeated same-method rows across orders without binary intermediate drift', () => {
    const orders = ['0.1', '0.2'].map(amount => ({
      ...split, totalAmount: amount, payments: [{ method: 'CASH', amount }],
    }));
    const result = aggregateOrderPayments(orders);
    expect(result.paymentBreakdown).toEqual({ CASH: 0.3 });
    expect(result.totalSales).toBe(0.3);
  });
  it.each([
    ['Decimal', [new Prisma.Decimal('0.1'), new Prisma.Decimal('0.2')]],
    ['number', [0.1, 0.2]],
    ['mixed', [new Prisma.Decimal('0.1'), '0.2', 0]],
  ])('adds %s order totals before the numeric response boundary', (_, amounts) => {
    const result = aggregateOrderPayments(amounts.map(totalAmount => ({ ...split, totalAmount, payments: [{ method: 'CASH', amount: totalAmount }] })));
    expect(result).toEqual({ totalSales: 0.3, paymentBreakdown: { CASH: 0.3 } });
    expect(typeof result.totalSales).toBe('number');
  });
  it.each([
    ['negative stored facts', ['-0.1', '-0.2'], -0.3],
    ['signed cancellation', ['0.1', '0.2', '-0.3'], 0],
    ['zero amounts', ['0', '-0.0000'], 0],
    ['four-place stored precision', ['0.1001', '0.2002'], 0.3003],
    ['unrounded fractional values', ['0.00001', '0.00002'], 0.00003],
  ])('preserves %s without introducing rounding or refund policy', (_, amounts, expected) => {
    const orders = amounts.map(totalAmount => ({ ...split, totalAmount, payments: [{ method: 'CASH', amount: totalAmount }] }));
    const before = JSON.stringify(orders);
    expect(aggregateOrderPayments(orders)).toEqual({ totalSales: expected, paymentBreakdown: { CASH: expected } });
    expect(JSON.stringify(orders)).toBe(before);
  });
  it('retains Number conversion limits rather than promising an exact decimal API', () => {
    const totalAmount = '9007199254740993';
    const result = aggregateOrderPayments([{ ...split, totalAmount, payments: [{ method: 'CASH', amount: totalAmount }] }]);
    expect(result.totalSales).toBe(new Prisma.Decimal(totalAmount).toNumber());
    expect(result.totalSales).toBe(9007199254740992);
    // This pure-helper input is outside Order Decimal(12, 4), not a DB range acceptance case.
    expect(typeof result.totalSales).toBe('number');
  });
  it('rejects offsetting discrepancies on individual orders even when the batch total balances', () => {
    expect(() => aggregateOrderPayments([
      { ...split, totalAmount: '0.1', payments: [{ method: 'CARD', amount: '0' }] },
      { ...split, totalAmount: '0.2', payments: [{ method: 'CARD', amount: '0.3' }] },
    ])).toThrow(/付款事實不完整/);
  });
});
