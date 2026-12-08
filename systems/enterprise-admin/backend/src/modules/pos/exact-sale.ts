import { type Product } from '@prisma/client';
import { decimalFromInteger, scaledInteger, addExactDecimals, parseQuantity, multiplyExactDecimals } from '../../kernel/common/exact-decimal.generated';
import { allocateAmount, lineAmount } from '../../kernel/money/amounts';
import { AppError } from '../../lib/errors';
import type { CheckoutDto } from './pos.schema';

import { allocationPolicy, CURRENCY, POLICY_VERSION } from '../../lib/test-finance-policy';

function storageAmount(raw: string) {
  const units = scaledInteger(raw, 4);
  if (units < 0n || units > 999999999999n) throw new Error('Amount outside decimal(12,4)');
  return decimalFromInteger(units, 4);
}

export function priceExactSale(dto: CheckoutDto, products: Map<string, Product>, lines: { id: string }[], version: string = POLICY_VERSION) {
  try {
    const priced = dto.cartItems.map((item, i) => {
      const unitPrice = storageAmount(products.get(item.productId)!.retailPrice.toFixed());
      const discountRate = item.discountRate ?? 0;
      const rate = scaledInteger(String(discountRate), 6);
      const fractionPaid = decimalFromInteger(100000000n - rate, 8);
      const finalUnitPrice = storageAmount(multiplyExactDecimals(unitPrice, fractionPaid));
      const quantity = parseQuantity({ amount: String(item.quantity), unit: 'STOCK_UNIT' }, new Map([['STOCK_UNIT', 0]]));
      const line = lineAmount({ currency: CURRENCY, amountPerUnit: finalUnitPrice, unit: quantity.unit }, quantity);
      return { id: lines[i].id, productId: item.productId, quantity: item.quantity, unitPrice, finalUnitPrice,
        discountRate, discountRateExact: String(discountRate), weight: storageAmount(line.amount) };
    });
    const subtotal = priced.reduce((sum, item) => addExactDecimals(sum, item.weight), '0');
    const orderDiscountAmount = storageAmount(String(dto.orderDiscountAmount ?? 0));
    const totalAmount = storageAmount(decimalFromInteger(scaledInteger(subtotal, 4) - scaledInteger(orderDiscountAmount, 4), 4));
    const allocated = subtotal === '0' ? priced.map(() => ({ amount: '0' }))
      : allocateAmount({ amount: totalAmount, currency: CURRENCY }, priced, {...allocationPolicy,version}).lines;
    const itemsData = priced.map(({ weight: _weight, ...line }, index) => ({ ...line, netAmount: allocated[index].amount }));
    const payments = dto.payments?.length ? dto.payments.map(p => ({ method: p.method, amount: storageAmount(String(p.amount)) }))
      : [{ method: dto.paymentMethod, amount: totalAmount }];
    if (payments.reduce((sum, p) => addExactDecimals(sum, p.amount), '0') !== totalAmount) throw new Error('Payments must equal the sale total');
    return { itemsData, totalAmount, orderDiscountAmount, payments, financePolicyVersion: version };
  } catch (error) {
    throw new AppError(422, error instanceof Error ? error.message : 'Invalid financial input', 'INVALID_EXACT_AMOUNT');
  }
}
