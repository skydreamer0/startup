import { scaledInteger } from '../common/exact-decimal.generated';

type StoredDecimal = { toFixed(): string };
type StoredAmount = {
  unitPrice: StoredDecimal;
  finalUnitPrice: StoredDecimal | null;
  quantity: number;
  discountRate: number;
  discountRateExact: StoredDecimal | null;
  netAmount: StoredDecimal | null;
};
type PostedSale = {
  totalAmount: StoredDecimal;
  discountAmount: StoredDecimal;
  items: readonly StoredAmount[];
  payments: readonly { amount: StoredDecimal }[];
};

function minor(value: StoredDecimal) {
  const units = scaledInteger(value.toFixed(), 4);
  if (units < 0n || units > 999999999999n) throw new Error('Invalid posted amount');
  return units;
}

// Only for an order posted with the existing exact, four-place policy. A legacy
// sale may have an unrounded intermediate price or a historical tender gap.
// Neither the current catalog nor a new policy is evidence for an old order.
export function matchesPostedAmounts(order: PostedSale) {
  try {
    if (!order.items.length || !order.payments.length) return false;
    const total = minor(order.totalAmount);
    if (order.payments.reduce((sum, p) => sum + minor(p.amount), 0n) !== total) return false;

    const lines = order.items.map(line => {
      if (!line.finalUnitPrice || !line.discountRateExact || !line.netAmount
          || !Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 2147483647) {
        throw new Error('Missing original line amounts');
      }
      const rate = scaledInteger(line.discountRateExact.toFixed(), 6);
      const final = minor(line.finalUnitPrice);
      if (rate < 0n || rate > 100000000n || rate !== scaledInteger(String(line.discountRate), 6)
          || minor(line.unitPrice) * (100000000n - rate) !== final * 100000000n) {
        throw new Error('Inconsistent posted discount');
      }
      const weight = final * BigInt(line.quantity);
      // priceExactSale bounds each extended line before allocating the
      // order discount. The sum across several valid lines may be larger.
      if (weight > 999999999999n) throw new Error('Line exceeds posting precision');
      return { weight, net: minor(line.netAmount) };
    });
    const subtotal = lines.reduce((sum, line) => sum + line.weight, 0n);
    if (subtotal - minor(order.discountAmount) !== total
        || lines.reduce((sum, line) => sum + line.net, 0n) !== total) return false;
    if (subtotal === 0n) return true;

    // Exact sales allocated by largest remainder. Old rows did not preserve an
    // input ordinal. Do not assign a tie to the first UUID or database row.
    // A tied group may divide the last units. No smaller remainder may win
    // while a larger one loses. Coupled with the sum, this bounds every line.
    let highestUnrounded = -1n;
    let lowestRounded = subtotal;
    for (const { weight, net } of lines) {
      const numerator = total * weight;
      const floor = numerator / subtotal;
      const rest = numerator % subtotal;
      if (net === floor) {
        if (rest > highestUnrounded) highestUnrounded = rest;
      } else if (rest > 0n && net === floor + 1n) {
        if (rest < lowestRounded) lowestRounded = rest;
      } else return false;
    }
    return highestUnrounded <= lowestRounded;
  } catch {
    return false;
  }
}
