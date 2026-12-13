import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { checkoutSchema, packageCheckoutSchema, reservedCheckoutSchema } from '../modules/pos/pos.schema';
import { reservationEmptyQuery, reservationReplayParams, reservationCommandQuery, reservationFilter,
  reservationHistory } from '../modules/inventory/reservations.schema';
import { reservedReceipt, reservedCommand, reservedLookupSchema } from '../modules/pos/reserved-checkout.generated';
import { checkoutPayloadHash, storedReservationSale } from '../modules/pos/checkout-command.service';

const intent = { payloadVersion: 3, commandId: randomUUID(), reservationId: randomUUID(), shiftId: randomUUID(),
  customerId: randomUUID(), expectedAmount: '100', expectedRevision: 1, paymentMethod: 'CASH',
  cartItems: [{ productId: randomUUID(), quantity: 4 }] };
const parse = (data: object) => reservedCheckoutSchema.body.parse(data);
const hash = (data: object) => checkoutPayloadHash(parse(data));

describe('reserved checkout has a separate, strict wire contract', () => {
  it('does not silently accept a second action, scope, version or cursor', () => {
    for (const schema of [reservedCheckoutSchema.query, reservedLookupSchema.query, reservationEmptyQuery]) {
      expect(schema.parse({})).toEqual({});
      for (const query of [{ commandId: intent.commandId }, { tenantId: randomUUID() }, { version: ['1', '3'] }]) {
        expect(schema.safeParse(query).success).toBe(false);
      }
    }
    const id = randomUUID();
    expect(reservedLookupSchema.params.parse({ commandId: id.toUpperCase() })).toEqual({ commandId: id });
    expect(reservationReplayParams.parse({ productId: id.toUpperCase() })).toEqual({ productId: id });
    expect(reservationCommandQuery.safeParse({ action: ['ACK', 'CANCEL'] }).success).toBe(false);
    expect(reservationFilter.safeParse({ after: [id, id] }).success).toBe(false);
    expect(reservationHistory.safeParse({ beforeRevision: ['2', '3'] }).success).toBe(false);
  });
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

describe('v3 result and lookup keep the original sale identity', () => {
  const at = '2026-12-13T00:00:00.000Z';
  const id = randomUUID(), tenantId = randomUUID();
  const result = {
    id, tenantId, customerId: intent.customerId, status: 'completed', totalAmount: '0.3', paymentStatus: 'paid',
    shippingAddress: null, orderNumber: 'R0001', businessDate: at, orderType: 'WALK_IN', paymentMethod: 'CASH',
    shiftId: intent.shiftId, discountAmount: '0', discountNote: null, salesStaffId: randomUUID(), createdAt: at, updatedAt: at,
    items: [{ id: randomUUID(), orderId: id, productId: intent.cartItems[0].productId, quantity: 3,
      unitPrice: '0.1', finalUnitPrice: '0.1000', discountRate: 0 }],
    payments: [{ id: randomUUID(), orderId: id, tenantId, method: 'CASH', amount: '0.30' }],
    reservation: { commandId: intent.commandId, reservationId: intent.reservationId, revision: 2, action: 'FULFILL',
      units: 3, delivered: 3, remaining: 4, orderId: id, expiresAt: at },
  };
  it('binds the stored order, actor, revision and command hash without reformatting the receipt', () => {
    const commandId = intent.commandId;
    const scope = { tenantId, storeId: tenantId, actorId: result.salesStaffId };
    const original = { ...intent, expectedAmount: '0.3000', cartItems: [{ ...intent.cartItems[0], quantity: 3 }] };
    const row = { orderId: result.id, expectedRevision: 1, payloadHash: hash(original),
      result: { ...result, totalAmount: '0.3000' } };
    expect(storedReservationSale(row, scope, commandId)).toEqual(row.result);
    expect(storedReservationSale({ ...row, orderId: randomUUID() }, scope, commandId)).toBeNull();
    expect(storedReservationSale({ ...row, expectedRevision: 2 }, scope, commandId)).toBeNull();
    expect(storedReservationSale(row, { ...scope, actorId: randomUUID() }, commandId)).toBeNull();
    for (const patch of [{ customerId: randomUUID() }, { shiftId: randomUUID() },
      { items: [{ ...result.items[0], productId: randomUUID() }] }]) {
      expect(storedReservationSale({ ...row, result: { ...result, ...patch } }, scope, commandId)).toBeNull();
    }
  });
  it('preserves original decimal spellings, declines unknown versions and unrelated fields', () => {
    expect(reservedReceipt.parse(result)).toEqual(result);
    for (const patch of [
      { tenantId: randomUUID() }, { totalAmount: '0.3001' }, { totalAmount: 0.3 }, { patient: 'private' },
      { shippingAddress: 'private' }, { items: [{ ...result.items[0], costPrice: '1' }] }, { payments: [] },
      { payments: [{ ...result.payments[0], orderId: randomUUID() }] },
      { reservation: { ...result.reservation, units: 4 } }, { resultVersion: 3 },
    ]) expect(reservedReceipt.safeParse({ ...result, ...patch }).success).toBe(false);
    const response = { status: 'SUCCEEDED', commandId: intent.commandId, payloadHash: '1'.repeat(64), result };
    expect(reservedCommand.parse(response)).toEqual(response);
    expect(reservedCommand.safeParse({ ...response, commandId: randomUUID() }).success).toBe(false);
    expect(reservedCommand.safeParse({ ...response, status: 'UNKNOWN' }).success).toBe(false);
  });
});
