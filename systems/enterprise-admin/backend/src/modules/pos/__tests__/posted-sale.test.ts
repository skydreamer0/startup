import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { allocateAmount } from '../../../kernel/money/amounts';
import { matchesPostedAmounts } from '../../../kernel/money/posted-sale';

const D = Prisma.Decimal;
const line = (unit: string, net = unit, rate = 0, final = unit) => ({
  unitPrice: new D(unit), netAmount: new D(net), discountRate: rate, discountRateExact: new D(rate),
  finalUnitPrice: new D(final), quantity: 1,
});
function sale(items: ReturnType<typeof line>[], total: string, discount = '0', payments = [total]) {
  return { items, totalAmount: new D(total), discountAmount: new D(discount),
    payments: payments.map(amount => ({ amount: new D(amount) })) };
}

describe('stored exact POS allocations, no catalog or ordering dependency', () => {
  it('checks the amount on each line, independent discounts and split payment balance', () => {
    const row = sale([line('20', '10', 50, '10'), line('20')], '30', '0', ['0.1', '0.2', '29.7']);
    expect(matchesPostedAmounts(row)).toBe(true);
    const [a, b] = row.items;
    expect(matchesPostedAmounts({ ...row, items: [{ ...a, netAmount: b.netAmount }, { ...b, netAmount: a.netAmount }] })).toBe(false);
    expect(matchesPostedAmounts({ ...row, items: [{ ...a, discountRate: 0 }, b] })).toBe(false);
    expect(matchesPostedAmounts({ ...row, items: [{ ...a, discountRateExact: new D('50.000001') }, b] })).toBe(false);
    expect(matchesPostedAmounts({ ...row, items: [{ ...a, unitPrice: new D('19') }, b] })).toBe(false);
    expect(matchesPostedAmounts({ ...row, payments: [{ amount: new D('30.0001') }] })).toBe(false);
    expect(matchesPostedAmounts({ ...row, payments: [{ amount: new D('31') }, { amount: new D('-1') }] })).toBe(false);
  });

  it('allows a tie in any returned row order but rejects a residual awarded to a smaller fraction', () => {
    for (const indices of [[0, 1, 2], [2, 0, 1], [0, 2, 1]]) {
      const lines = [line('10', '9.6667'), line('10', '9.6667'), line('10', '9.6666')];
      expect(matchesPostedAmounts(sale(indices.map(i => lines[i]), '29', '1'))).toBe(true);
    }
    expect(matchesPostedAmounts(sale([line('1'), line('2', '1.9999')], '2.9999', '0.0001'))).toBe(true);
    expect(matchesPostedAmounts(sale([line('1', '0.9999'), line('2')], '2.9999', '0.0001'))).toBe(false);
  });

  it('handles zero, a complete discount, the column maximum, excess precision and missing facts', () => {
    expect(matchesPostedAmounts(sale([line('0')], '0'))).toBe(true);
    expect(matchesPostedAmounts(sale([line('1', '0', 100, '0')], '0'))).toBe(true);
    expect(matchesPostedAmounts(sale([line('99999999.9999')], '99999999.9999'))).toBe(true);
    expect(matchesPostedAmounts(sale([line('100000000')], '100000000'))).toBe(false);
    const large = line('50000000', '49999999.5');
    expect(matchesPostedAmounts(sale([large, { ...large }], '99999999', '1'))).toBe(true);
    expect(matchesPostedAmounts(sale([{ ...line('50000000', '99999999'), quantity: 2 }], '99999999', '1'))).toBe(false);
    expect(matchesPostedAmounts(sale([line('0.00001')], '0.00001'))).toBe(false);
    expect(matchesPostedAmounts(sale([], '0'))).toBe(false);
    expect(matchesPostedAmounts(sale([line('0')], '0', '0', []))).toBe(false);
    expect(matchesPostedAmounts({ ...sale([], '0'), items: [{ ...line('0'), discountRateExact: null }] })).toBe(false);
  });

  it('recognizes each stored allocation after reversal of the read order (seed 0x20261213)', () => {
    let seed = 0x20261213;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % limit;
    };
    const money = (n: number) => new D(n).div(10000).toFixed();
    for (let attempt = 0; attempt < 192; attempt += 1) {
      const values = Array.from({ length: 2 + random(9) }, () => 1 + random(10000000));
      const subtotal = values.reduce((sum, n) => sum + n, 0);
      const total = random(subtotal + 1);
      const { lines } = allocateAmount({ amount: money(total), currency: 'TWD' },
        values.map((n, i) => ({ id: String(i), weight: money(n) })),
        { version: 'TEST_ONLY_V1', method: 'LARGEST_REMAINDER', tieBreak: 'INPUT_ORDER', precision: 4 });
      const rows = values.map((v, i) => line(money(v), lines[i].amount)).reverse();
      const stored = sale(rows, money(total), money(subtotal - total));
      expect(matchesPostedAmounts(stored), 'seed 0x20261213, case ' + attempt).toBe(true);
      rows[0].netAmount = rows[0].netAmount.plus('0.0002');
      rows[1].netAmount = rows[1].netAmount.minus('0.0002');
      expect(matchesPostedAmounts(stored), 'offset transfer ' + attempt).toBe(false);
    }
  });
});
