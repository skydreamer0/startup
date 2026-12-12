import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { checkoutSchema, packageCheckoutSchema, reservedCheckoutSchema } from '../modules/pos/pos.schema';
import { checkoutPayloadHash } from '../modules/pos/checkout-command.service';

const intent = { payloadVersion: 3, commandId: randomUUID(), reservationId: randomUUID(), shiftId: randomUUID(),
  customerId: randomUUID(), expectedAmount: '100', expectedRevision: 1, paymentMethod: 'CASH',
  cartItems: [{ productId: randomUUID(), quantity: 4 }] };
const parse = (data: object) => reservedCheckoutSchema.body.parse(data);
const hash = (data: object) => checkoutPayloadHash(parse(data));

describe('reserved checkout has a separate, strict wire contract', () => {
  it('canonicalizes decimal money and IDs before hashing', () => {
    const first = hash(intent);
    expect(hash({ ...intent, commandId: randomUUID(), reservationId: intent.reservationId.toUpperCase(), expectedAmount: '100.0000' })).toBe(first);
    expect(parse({ ...intent, expectedAmount: '10.0500' }).expectedAmount).toBe('10.05');
    expect(parse({ ...intent, expectedAmount: '0.0100' }).expectedAmount).toBe('0.01');
    expect(parse({ ...intent, expectedAmount: '0.0001' }).expectedAmount).toBe('0.0001');
    expect(parse({ ...intent, expectedAmount: '0.0000' }).expectedAmount).toBe('0');
    for (const other of [{ expectedAmount: '100.0001' }, { reservationId: randomUUID() },
      { expectedRevision: 2 }, { paymentMethod: 'CARD' }, { customerId: randomUUID() }]) {
      expect(hash({ ...intent, ...other })).not.toBe(first);
    }
  });
  it('rejects unsupported versions, actors, pricing and mixed carts before posting', () => {
    expect(checkoutSchema.body.safeParse(intent).success).toBe(false);
    expect(packageCheckoutSchema.body.safeParse(intent).success).toBe(false);
    for (const extra of [{ payloadVersion: 2 }, { actorId: randomUUID() }, { batchId: randomUUID() },
      { expectedAmount: '100.00001' }, { expectedAmount: 100 }, { expectedAmount: '1e2' },
      { customerId: undefined }, { expectedRevision: 0 }, { payments: [] }, { orderDiscountAmount: 0.01 },
      { cartItems: [...intent.cartItems, ...intent.cartItems] },
      { cartItems: [{ ...intent.cartItems[0], packageRevisionId: randomUUID() }] }]) {
      expect(reservedCheckoutSchema.body.safeParse({ ...intent, ...extra }).success).toBe(false);
    }
  });
});
