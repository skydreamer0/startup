import { z } from 'zod';
import { AppError } from '../../lib/errors';
import type { CheckoutDto } from './pos.schema';

// Frozen JSON from the first persisted POS command. The business-date
// migration was additive. Older receipts can omit this field entirely.
// Validate without transforming, padding, re-pricing or reordering any data.
const id = z.string().min(1).refine(value => value.trim().length > 0);
const stamp = z.iso.datetime({ offset: true });
const amount = z.string().regex(/^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?(?![\s\S])/);
const method = z.enum(['CASH', 'CARD', 'LINE_PAY', 'TRANSFER', 'OTHER']);
const item = z.strictObject({
  id, orderId: id, productId: id, quantity: z.int().positive().max(2_147_483_647),
  unitPrice: amount, discountRate: z.number().min(0).max(100), finalUnitPrice: amount,
});
const payment = z.strictObject({ id, orderId: id, tenantId: id, method, amount });
const sale = z.strictObject({
  id, tenantId: id, customerId: id, status: z.literal('completed'), paymentStatus: z.literal('paid'),
  totalAmount: amount, shippingAddress: z.null(), orderNumber: id,
  businessDate: stamp.nullable().optional(), orderType: z.literal('WALK_IN'), paymentMethod: method,
  shiftId: id, discountAmount: amount, discountNote: z.string().nullable(), salesStaffId: id.nullable(),
  createdAt: stamp, updatedAt: stamp, items: z.array(item).min(1), payments: z.array(payment).min(1),
});

function unverified(): never {
  throw new AppError(503, '無法核對原結帳回條，請以原指令查回', 'COMMAND_UNKNOWN');
}

type Link = { orderId: string | null; tenantId: string; payloadHash: string };
const unique = (rows: {id: string}[]) => new Set(rows.map(row => row.id)).size === rows.length;

export function verifyStoredSale(raw: unknown, link: Link, input?: CheckoutDto) {
  const parsed = sale.safeParse(raw);
  if (!parsed.success || !/^[a-f0-9]{64}(?![\s\S])/.test(link.payloadHash)) unverified();
  const row = parsed.data;
  if (row.id !== link.orderId || row.tenantId !== link.tenantId || !unique(row.items) || !unique(row.payments)
      || row.items.some(line => line.orderId !== row.id)
      || row.payments.some(line => line.orderId !== row.id || line.tenantId !== row.tenantId)) unverified();
  // Old split tenders could use a cent tolerance. No new payment policy is
  // retroactive. A GET also lacks the original inputs for re-computing a hash.
  if (input) {
    const key = (line: { productId: string; quantity: number }) => JSON.stringify([line.productId, line.quantity]);
    const actual = row.items.map(key).sort();
    const expected = input.cartItems.map(key).sort();
    if (row.paymentMethod !== input.paymentMethod || row.shiftId !== input.shiftId
        || (input.customerId !== undefined && row.customerId !== input.customerId)
        || (input.salesStaffId !== undefined && row.salesStaffId !== input.salesStaffId)
        || expected.length !== actual.length || actual.some((value, index) => value !== expected[index])) unverified();
  }
}
