import { expect, it } from 'vitest';
import { allocateAmount, type AllocationPolicy, lineAmount, proportionalAmount, remainingAfterRefund } from '../kernel/money/amounts';
import { convertQuantity } from '../kernel/quantity/conversion';
import { addExactDecimals, decimalFromInteger, multiplyExactDecimals, scaledInteger } from '../platform/commands/exact-decimal.generated';

const testPolicy: AllocationPolicy = { version: 'TEST_ONLY_v1', precision: 2, method: 'LARGEST_REMAINDER', tieBreak: 'INPUT_ORDER' };
const money = (amount: string) => ({ amount, currency: 'TWD' });
const pack = { packageId: 'TEST_PACK', packageRevision: 3, fromUnit: 'box', fromRevision: 2, fromPrecision: 1,
  toUnit: 'piece', toRevision: 5, toPrecision: 0, factor: '12' };

it('retains fractional prices, quantities and rates until an explicit allocation', () => {
  expect(addExactDecimals('0.1', '0.2')).toBe('0.3');
  expect(lineAmount({ currency: 'TWD', amountPerUnit: '0.125', unit: 'piece' }, { unit: 'piece', amount: '2' })).toEqual(money('0.25'));
  expect(proportionalAmount(money('9007199254740993'), { fraction: '0.125' })).toEqual(money('1125899906842624.125'));
  expect(() => proportionalAmount(money('1'), { fraction: '1.01' })).toThrow();
  expect(() => lineAmount({ currency: 'TWD', amountPerUnit: '1', unit: 'piece' }, { unit: 'box', amount: '2' })).toThrow();
  expect(() => multiplyExactDecimals('9'.repeat(64), '2')).toThrow();
});

it('assigns residual minor units by descending remainder with an explicit tie policy and freezes its version', () => {
  const policy = { ...testPolicy };
  const lines = ['A', 'B', 'C'].map(id => ({ id, weight: '0.1' }));
  const split = allocateAmount(money('0.05'), lines, policy);
  policy.version = 'TEST_ONLY_v2';
  expect(split.policy.version).toBe('TEST_ONLY_v1');
  expect(split.lines.map(l => l.amount)).toEqual(['0.02', '0.02', '0.01']);
  expect(() => allocateAmount(money('0.001'), lines, policy)).toThrow();
  expect(() => allocateAmount(money('-1'), lines, policy)).toThrow();
  expect(() => allocateAmount(money('1'), [lines[0], lines[0]], policy)).toThrow();
  expect(() => allocateAmount(money('1'), [{ id: 'A', weight: '0' }], policy)).toThrow();
});

it('conserves each synthetic allocation and bounds partial refunds over 256 seeded cases', () => {
  let seed = 185n;
  function sample() { seed = (48271n * seed) % 2147483647n; return seed; }
  for (let i = 0; i < 256; i++) {
    const total = decimalFromInteger(sample(), 2);
    const lines = ['A', 'B', 'C', 'D'].map(id => ({ id, weight: decimalFromInteger(sample() % 37n + 1n, 1) }));
    const shares = allocateAmount(money(total), lines, testPolicy).lines;
    let refunded = '0';
    for (const share of shares) {
      expect(() => remainingAfterRefund(money(total), money(refunded), share)).not.toThrow();
      refunded = addExactDecimals(refunded, share.amount);
    }
    expect(refunded).toBe(total);
    expect(remainingAfterRefund(money(total), money(refunded), money('0'))).toEqual(money('0'));
    expect(() => remainingAfterRefund(money(total), money(refunded), money('0.01'))).toThrow();
    expect(decimalFromInteger(scaledInteger(total, 2), 2)).toBe(total);
  }
  expect(() => remainingAfterRefund(money('1'), money('0'), { currency: 'USD', amount: '1' })).toThrow();
});

it('reproduces a conversion from its original package and unit revisions after the catalog changes', () => {
  const current = { ...pack };
  const original = convertQuantity({ unit: 'box', amount: '1.5' }, current);
  expect(original.converted).toEqual({ unit: 'piece', amount: '18' });
  current.factor = '24'; current.packageRevision++;
  expect(convertQuantity(original.input, original.snapshot)).toEqual(original);
  expect(convertQuantity(original.input, current).converted.amount).toBe('36');
  expect(() => convertQuantity({ unit: 'piece', amount: '1' }, pack)).toThrow();
  expect(() => convertQuantity({ unit: 'box', amount: '0.1' }, pack)).toThrow();
  expect(() => convertQuantity({ unit: 'box', amount: '1' }, { ...pack, packageRevision: -1 })).toThrow();
});

it('uses the shared quantity precision contract for both conversion units', () => {
  const quantity = { unit: 'box', amount: '0.1' };
  const snapshot = { ...pack, fromPrecision: 63, toPrecision: 63 };
  expect(convertQuantity(quantity, snapshot).converted).toEqual({ unit: 'piece', amount: '1.2' });
  for (const field of ['fromPrecision', 'toPrecision'] as const) {
    for (const invalid of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => convertQuantity(quantity, { ...snapshot, [field]: invalid })).toThrow();
    }
  }
});
