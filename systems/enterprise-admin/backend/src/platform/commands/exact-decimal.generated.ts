// Generated from packages/contracts/src/common/exact-decimal.ts.
// Transport bounds limit parsing cost. Each operation supplies its approved unit policy.
const canonical = /^(?:0|-?[1-9][0-9]*(?:\.[0-9]*[1-9])?|-?0\.[0-9]*[1-9])(?![\s\S])/;

export function parseExactDecimal(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 64 || !canonical.test(raw)) {
    throw new Error('Expected a canonical decimal string of at most 64 characters');
  }
  return raw;
}

export function decimalPlaces(value: string): number {
  return parseExactDecimal(value).split('.')[1]?.length ?? 0;
}

export function scaledInteger(value: string, scale: number): bigint {
  const [whole, fraction = ''] = parseExactDecimal(value).split('.');
  if (!Number.isSafeInteger(scale) || scale < fraction.length || scale > 64) {
    throw new Error('Unsupported decimal scale or excess precision');
  }
  return BigInt(whole + fraction.padEnd(scale, '0'));
}

export function decimalFromInteger(value: bigint, scale: number): string {
  // Multiplication can temporarily double the wire precision before normalization.
  if (!Number.isSafeInteger(scale) || scale < 0 || scale > 128) throw new Error('Unsupported decimal scale');
  const digits = (value < 0n ? -value : value).toString().padStart(scale + 1, '0');
  const fraction = scale ? digits.slice(-scale).replace(/0+$/, '') : '';
  return parseExactDecimal((value < 0n ? '-' : '') + (scale ? digits.slice(0, -scale) : digits)
    + (fraction ? '.' + fraction : ''));
}

export function addExactDecimals(a: string, b: string): string {
  const scale = Math.max(decimalPlaces(a), decimalPlaces(b));
  return decimalFromInteger(scaledInteger(a, scale) + scaledInteger(b, scale), scale);
}

export function multiplyExactDecimals(a: string, b: string): string {
  const left = decimalPlaces(a);
  const right = decimalPlaces(b);
  return decimalFromInteger(scaledInteger(a, left) * scaledInteger(b, right), left + right);
}

export type Quantity = Readonly<{ unit: string; amount: string }>;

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
