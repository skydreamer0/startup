import { Prisma, type Product } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { priceExactSale } from '../modules/pos/exact-sale';
import type { CheckoutDto } from '../modules/pos/pos.schema';

const quote = (prices: string[], options: Partial<CheckoutDto> = {}) => {
  const ids = prices.map((_, i) => String(i));
  const products = new Map(ids.map((id, i) => [id, { retailPrice: new Prisma.Decimal(prices[i]) } as Product]));
  const dto = { commandId: 'fixture', shiftId: 'shift', paymentMethod: 'CASH' as const, orderDiscountAmount: 0,
    cartItems: ids.map(productId => ({ productId, quantity: 1, discountRate: 0 })), ...options };
  return priceExactSale(dto, products, ids.map(id => ({ id })));
};

describe('TEST_ONLY sale snapshots', () => {
  it('balances exact split tenders and freezes a deterministic order discount for refunds', () => {
    const split = quote(['0.1', '0.2'], { payments: [{ method: 'CASH', amount: 0.1 }, { method: 'CARD', amount: 0.2 }] });
    expect(split.totalAmount).toBe('0.3');
    expect(split.payments.map(p => p.amount)).toEqual(['0.1', '0.2']);
    const tie = quote(['10', '10'], { orderDiscountAmount: 0.0001 });
    expect(tie.itemsData.map(i => i.netAmount)).toEqual(['10', '9.9999']);
    expect(tie.totalAmount).toBe('19.9999');
    expect(quote(['20'], { cartItems: [{ productId: '0', quantity: 3, discountRate: 12.5 }] }).itemsData[0])
      .toMatchObject({ finalUnitPrice: '17.5', netAmount: '52.5', discountRateExact: '12.5' });
  });
  it('rejects mismatched payment, unattainable persistence precision, overflow and excessive discounts', () => {
    expect(() => quote(['0.3'], { payments: [{ method: 'CASH', amount: 0.2999 }] })).toThrow();
    expect(() => quote(['0.0001'], { cartItems: [{ productId: '0', quantity: 1, discountRate: 50 }] })).toThrow();
    expect(() => quote(['99999999.9999', '0.0001'])).toThrow();
    expect(() => quote(['10'], { orderDiscountAmount: 10.0001 })).toThrow();
  });
});
