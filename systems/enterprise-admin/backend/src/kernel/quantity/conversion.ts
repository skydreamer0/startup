import { type Quantity, multiplyExactDecimals, parseExactDecimal, parseQuantity } from '../../platform/commands/exact-decimal.generated';
import { parseRevision } from '../../platform/commands/command-metadata.generated';

export type ConversionSnapshot = Readonly<{
  packageId: string; packageRevision: number;
  fromUnit: string; fromRevision: number; fromPrecision: number;
  toUnit: string; toRevision: number; toPrecision: number;
  factor: string;
}>;

export function convertQuantity(quantity: Quantity, snapshot: ConversionSnapshot) {
  if (![snapshot.packageId, snapshot.fromUnit, snapshot.toUnit].every(v => typeof v === 'string' && !!v.trim())) {
    throw new Error('Missing package or unit identifier');
  }
  for (const value of [snapshot.packageRevision, snapshot.fromRevision, snapshot.toRevision]) parseRevision(value);
  if (![snapshot.fromPrecision, snapshot.toPrecision].every(v => Number.isSafeInteger(v) && v >= 0 && v <= 62)) {
    throw new Error('Invalid quantity precision');
  }
  const factor = parseExactDecimal(snapshot.factor);
  if (factor === '0' || factor.startsWith('-')) throw new Error('Nonpositive conversion factor');
  if (snapshot.fromUnit === snapshot.toUnit && (factor !== '1' || snapshot.fromRevision !== snapshot.toRevision
      || snapshot.fromPrecision !== snapshot.toPrecision)) throw new Error('Inconsistent identity conversion');
  const input = parseQuantity(quantity, new Map([[snapshot.fromUnit, snapshot.fromPrecision]]));
  const converted = parseQuantity({ unit: snapshot.toUnit, amount: multiplyExactDecimals(input.amount, factor) },
    new Map([[snapshot.toUnit, snapshot.toPrecision]]));
  return { input, converted, snapshot: { ...snapshot } };
}
