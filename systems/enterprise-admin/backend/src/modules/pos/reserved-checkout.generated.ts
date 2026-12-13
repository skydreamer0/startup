// Generated from packages/contracts/src/v2/reserved-checkout.ts.
import { z } from 'zod';

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const method = z.enum(['CASH', 'CARD', 'LINE_PAY', 'TRANSFER', 'OTHER']);

// Separate strict wire version. No guessed customer, package conversion, discount or tender.
export const reservedLookupSchema = {
  params: z.strictObject({ commandId: uuid }),
  query: z.strictObject({}),
};

export const reservedCheckoutSchema = {
  query: z.strictObject({}),
  body: z.strictObject({
    payloadVersion: z.literal(3), commandId: uuid,
    reservationId: uuid,
    expectedRevision: z.int().positive().max(2_147_483_647),
    shiftId: uuid,
    customerId: uuid,
    cartItems: z.array(z.strictObject({
      productId: uuid, quantity: z.int().positive().max(2_147_483_647),
      discountRate: z.literal(0).default(0),
    })).length(1),
    paymentMethod: method,
    // Normalize insignificant zeroes before hashing, with no floating-point conversion.
    expectedAmount: z.string().regex(/^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?$/)
      .transform(value => value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value),
    orderDiscountAmount: z.literal(0).default(0),
  }),
};

const key = z.string().uuid();
const stamp = z.iso.datetime({ precision: 3 });
const amount = z.string().regex(/^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?$/);
const count = z.int().min(0).max(2_147_483_647);
const positive = count.positive();
function money(value: string) {
  const [whole, fractional = ''] = value.split('.');
  return BigInt(whole + fractional.padEnd(4, '0'));
}
const item = z.strictObject({
  id: key, orderId: key, productId: key, quantity: positive, discountRate: z.literal(0),
  unitPrice: amount, finalUnitPrice: amount,
});
const payment = z.strictObject({ id: key, orderId: key, tenantId: key, method, amount });
const delivery = z.strictObject({
  reservationId: key, commandId: key, orderId: key, revision: positive, units: positive,
  remaining: count, delivered: positive, action: z.literal('FULFILL'), expiresAt: stamp,
});

// V3 has a single physical line, one original payment and no discount or
// shipping fields. Validate the stored receipt without rewriting any amount.
export const reservedReceipt = z.strictObject({
  id: key, tenantId: key, customerId: key, status: z.literal('completed'), totalAmount: amount,
  paymentStatus: z.literal('paid'), shippingAddress: z.null(), orderNumber: z.string().min(1),
  businessDate: stamp, orderType: z.literal('WALK_IN'), paymentMethod: method, shiftId: key,
  discountAmount: amount, discountNote: z.null(), salesStaffId: key, createdAt: stamp, updatedAt: stamp,
  items: z.array(item).length(1), payments: z.array(payment).length(1), reservation: delivery,
}).refine(value => {
  const { id, items: [line], payments: [paid], reservation: r } = value;
  if (!line || !paid || ![value.totalAmount, value.discountAmount, line.unitPrice, line.finalUnitPrice, paid.amount]
    .every(v => amount.safeParse(v).success)) return false;
  return line.orderId === id && paid.orderId === id && r.orderId === id
    && r.revision >= 2 && line.quantity === r.units && r.delivered >= r.units
    && r.delivered + r.remaining <= 2_147_483_647
    && paid.tenantId === value.tenantId && paid.method === value.paymentMethod
    && money(paid.amount) === money(value.totalAmount) && money(value.discountAmount) === 0n
    && money(line.unitPrice) === money(line.finalUnitPrice)
    && money(line.unitPrice) * BigInt(line.quantity) === money(value.totalAmount);
});
export const reservedCommand = z.discriminatedUnion('status', [
  z.strictObject({ commandId: key, status: z.literal('UNKNOWN') }),
  z.strictObject({ commandId: key, status: z.literal('SUCCEEDED'),
    payloadHash: z.string().regex(/^[0-9a-f]{64}$/), result: reservedReceipt }),
]).refine(value => value.status === 'UNKNOWN' || value.result.reservation.commandId === value.commandId);
