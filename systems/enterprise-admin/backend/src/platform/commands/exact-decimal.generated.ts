// Generated from packages/contracts/src/common/exact-decimal.ts.
// Transport bounds limit parsing cost. Each operation supplies its approved unit policy.
const canonical = /^(?:0|-?[1-9][0-9]*(?:\.[0-9]*[1-9])?|-?0\.[0-9]*[1-9])(?![\s\S])/;

export function parseExactDecimal(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 64 || !canonical.test(raw)) {
    throw new Error('Expected a canonical decimal string of at most 64 characters');
  }
  return raw;
}

export function addExactDecimals(a: string, b: string): string {
  const parts = [a, b].map(value => parseExactDecimal(value).split('.'));
  const scale = Math.max(...parts.map(([, fraction = '']) => fraction.length));
  const sum = parts.reduce((total, [whole, fraction = '']) =>
    total + BigInt(whole + fraction.padEnd(scale, '0')), 0n);
  const digits = (sum < 0n ? -sum : sum).toString().padStart(scale + 1, '0');
  const fraction = scale ? digits.slice(-scale).replace(/0+$/, '') : '';
  return parseExactDecimal((sum < 0n ? '-' : '') + (scale ? digits.slice(0, -scale) : digits)
    + (fraction ? '.' + fraction : ''));
}

export function parseQuantity(raw: unknown, units: ReadonlyMap<string, number>) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('Invalid quantity');
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).length !== 2 || !Object.prototype.hasOwnProperty.call(value, 'unit') || !Object.prototype.hasOwnProperty.call(value, 'amount')
      || typeof value.unit !== 'string' || !value.unit.length) throw new Error('Invalid quantity fields');
  const precision = units.get(value.unit);
  const amount = parseExactDecimal(value.amount);
  if (precision === undefined || !Number.isSafeInteger(precision) || precision < 0
      || (amount.split('.')[1]?.length ?? 0) > precision) throw new Error('Invalid unit or precision');
  return { amount, unit: value.unit };
}
