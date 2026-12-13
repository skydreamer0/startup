import { describe, expect, it } from 'vitest';
import { checkoutSchema, checkoutCommandQuerySchema, packageCheckoutSchema, refundOrderSchema } from '../pos.schema';

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const product = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const revision = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const sale = { commandId: id.toUpperCase(), shiftId: id, paymentMethod: 'CASH',
  cartItems: [{ productId: product.toUpperCase(), quantity: 2 }] };
const line = { ...sale.cartItems[0], packageRevisionId: revision.toUpperCase(), packageCount: 1 };
const mixed = { ...sale, payloadVersion: 2, cartItems: [line, sale.cartItems[0]] };

describe('actual POS checkout route schemas', () => {
  it('keeps v1 defaults, normalization, optional markers and legacy stripping', () => {
    const parsed = checkoutSchema.body.parse({ ...sale, addedByClient: 'metadata' });
    expect(parsed).toEqual({ commandId: id, shiftId: id, paymentMethod: 'CASH', orderDiscountAmount: 0,
      cartItems: [{ productId: product, quantity: 2, discountRate: 0 }] });
    for (const key of ['version', 'resultVersion', 'schemaVersion', 'payloadVersion']) {
      expect(checkoutSchema.body.parse({ ...sale, [key]: 1 })).toEqual({ ...parsed, [key]: 1 });
      expect(checkoutSchema.body.safeParse({ ...sale, [key]: '1' }).success).toBe(false);
    }
    expect(checkoutCommandQuerySchema.params.parse({ commandId: id.toUpperCase() })).toEqual({ commandId: id });
    expect(checkoutCommandQuerySchema.params.safeParse({ commandId: 'bad' }).success).toBe(false);
  });

  it('retains the original mixed cart order and rejects unpaired or unversioned package commands', () => {
    expect(packageCheckoutSchema.body.parse(mixed)).toMatchObject({ commandId: id, payloadVersion: 2,
      cartItems: [
        { productId: product, quantity: 2, discountRate: 0, packageCount: 1, packageRevisionId: revision },
        { productId: product, quantity: 2, discountRate: 0 },
      ] });
    expect(checkoutSchema.body.safeParse(mixed).success).toBe(false);
    for (const bad of [sale, { ...mixed, payloadVersion: 1 }, { ...mixed, payloadVersion: 3 },
      { ...mixed, cartItems: sale.cartItems }, { ...mixed, cartItems: [{ ...line, packageRevisionId: undefined }] },
      { ...mixed, cartItems: [{ ...line, packageCount: undefined }] }, { ...mixed, expectedRevision: 1 }]) {
      expect(packageCheckoutSchema.body.safeParse(bad).success).toBe(false);
    }
  });

  it('never strips the fields that select a different posting path into a loose sale', () => {
    for (const key of ['reservationId', 'expectedRevision', 'expectedAmount', 'packageRevisionId', 'packageCount',
        'packageId', 'tenantId', 'storeId', 'actorId']) {
      for (const patch of [{ [key]: id }, { [key]: null }, { [key]: 0 }]) {
        expect(checkoutSchema.body.safeParse({ ...sale, ...patch }).success).toBe(false);
        expect(checkoutSchema.body.safeParse({ ...sale, payloadVersion: 1, ...patch }).success).toBe(false);
        expect(checkoutSchema.body.safeParse({ ...sale, cartItems: [{ ...sale.cartItems[0], ...patch }] }).success).toBe(false);
        expect(checkoutSchema.body.safeParse({ ...sale, payments: [{ method: 'CASH', amount: 0, ...patch }] }).success).toBe(false);
      }
    }
    expect(checkoutSchema.body.safeParse({ ...sale, cartItems: [line] }).success).toBe(false);
    expect(packageCheckoutSchema.body.safeParse({ ...mixed, cartItems: [{ ...line, reservationId: id }] }).success).toBe(false);
    for (const schema of [checkoutSchema, packageCheckoutSchema, checkoutCommandQuerySchema, refundOrderSchema]) {
      expect(schema.query.parse({})).toEqual({});
      for (const query of [{ payloadVersion: '3' }, { commandId: [id, id] }, { tenantId: 'foreign' }]) {
        expect(schema.query.safeParse(query).success).toBe(false);
      }
    }
  });

  it('keeps the legacy refund registration as a reason-only request', () => {
    expect(refundOrderSchema.params.parse({ orderId: id.toUpperCase() })).toEqual({ orderId: id });
    expect(refundOrderSchema.body.parse({})).toEqual({});
    expect(refundOrderSchema.body.parse({ reason: ' 合成測具 ' })).toEqual({ reason: '合成測具' });
    for (const bad of [{ amount: '1' }, { restock: true }, { items: [] }, { reason: 'x'.repeat(1001) }]) {
      expect(refundOrderSchema.body.safeParse(bad).success).toBe(false);
    }
  });
});
