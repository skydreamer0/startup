import { type Quantity, decimalFromInteger, decimalPlaces, multiplyExactDecimals, parseExactDecimal, scaledInteger } from '../../platform/commands/exact-decimal.generated';

export type MoneyAmount = Readonly<{ currency: string; amount: string }>;
export type UnitPrice = Readonly<{ currency: string; amountPerUnit: string; unit: string }>;
export type Rate = Readonly<{ fraction: string }>;

function nonnegative(value: string) {
  if (parseExactDecimal(value).startsWith('-')) throw new Error('Expected a nonnegative amount');
  return value;
}

function currencyCode(code: string) {
  if (typeof code !== 'string' || !/^[A-Z]{3}$/.test(code) || code.length !== 3) throw new Error('Invalid currency code');
  return code;
}

export function lineAmount(price: UnitPrice, quantity: Quantity): MoneyAmount {
  if (typeof price.unit !== 'string' || !price.unit.trim() || price.unit !== quantity.unit) throw new Error('Unit price and quantity units differ');
  return { currency: currencyCode(price.currency), amount: multiplyExactDecimals(nonnegative(price.amountPerUnit), nonnegative(quantity.amount)) };
}

export function proportionalAmount(money: MoneyAmount, rate: Rate): MoneyAmount {
  const fraction = nonnegative(rate.fraction);
  if (fraction !== '0' && fraction !== '1' && !fraction.startsWith('0.')) throw new Error('Rate must be between zero and one');
  return { currency: currencyCode(money.currency), amount: multiplyExactDecimals(nonnegative(money.amount), fraction) };
}

export function remainingAfterRefund(paid: MoneyAmount, refunded: MoneyAmount, requested: MoneyAmount): MoneyAmount {
  const currency = currencyCode(paid.currency);
  if (refunded.currency !== currency || requested.currency !== currency) throw new Error('Refund currency mismatch');
  const values = [paid, refunded, requested].map(m => nonnegative(m.amount));
  const scale = Math.max(...values.map(decimalPlaces));
  const [original, prior, next] = values.map(v => scaledInteger(v, scale));
  const remaining = original - prior - next;
  if (remaining < 0n) throw new Error('Refund exceeds remaining amount');
  return { currency, amount: decimalFromInteger(remaining, scale) };
}

export type AllocationPolicy = Readonly<{
  version: string;
  precision: number;
  method: 'LARGEST_REMAINDER';
  tieBreak: 'INPUT_ORDER';
}>;

export function allocateAmount(total: MoneyAmount, lines: readonly { id: string; weight: string }[], policy: AllocationPolicy) {
  if (typeof policy.version !== 'string' || !policy.version.trim() || policy.method !== 'LARGEST_REMAINDER'
      || policy.tieBreak !== 'INPUT_ORDER' || !Number.isInteger(policy.precision) || policy.precision < 0 || policy.precision > 62) {
    throw new Error('Invalid allocation policy');
  }
  const currency = currencyCode(total.currency);
  const minor = scaledInteger(nonnegative(total.amount), policy.precision);
  if (!lines.length || new Set(lines.map(l => l.id)).size !== lines.length || lines.some(l => typeof l.id !== 'string' || !l.id.trim())) {
    throw new Error('Expected distinct allocation line IDs');
  }
  const scale = lines.reduce((max, l) => Math.max(max, decimalPlaces(nonnegative(l.weight))), 0);
  const weights = lines.map(l => scaledInteger(l.weight, scale));
  const sum = weights.reduce((a, b) => a + b, 0n);
  if (sum === 0n) throw new Error('At least one positive weight required');
  const shares = weights.map((weight, index) => {
    const numerator = minor * weight;
    return { index, units: numerator / sum, remainder: numerator % sum };
  });
  let residual = minor - shares.reduce((a, b) => a + b.units, 0n);
  // Stable sort preserves input order for exactly tied remainders.
  for (const share of [...shares].sort((a, b) => a.remainder > b.remainder ? -1 : a.remainder < b.remainder ? 1 : 0)) {
    if (residual === 0n) break;
    share.units += 1n;
    residual -= 1n;
  }
  return { policy: { ...policy }, lines: shares.map(s => ({ id: lines[s.index].id, currency, amount: decimalFromInteger(s.units, policy.precision) })) };
}
