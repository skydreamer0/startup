// Generated from packages/contracts/src/v1/checkout-command.ts.
import { z } from 'zod';

// Both routes return v1 receipts. The reviewed-package route has a distinct
// v2 request. Keep the defaults, key folding and unknown-field behavior used
// by persisted checkouts. Validation must not rewrite an intent on replay.
// Preserve harmless client metadata. Never strip the fields that select
// a different posting path and then silently sell the same units as loose stock.
const otherIntent = {
  reservationId: z.never().optional(), expectedRevision: z.never().optional(),
  expectedAmount: z.never().optional(), packageRevisionId: z.never().optional(),
  packageCount: z.never().optional(), packageId: z.never().optional(),
  storeId: z.never().optional(), actorId: z.never().optional(), tenantId: z.never().optional(),
};
const noQuery = z.strictObject({});
export const checkoutIntent = z.object(otherIntent);

const paymentEntrySchema = z.object({
  ...otherIntent,
  method: z.enum(['CASH', 'CARD', 'LINE_PAY', 'TRANSFER', 'OTHER']),
  amount: z.number().min(0),
});

export const checkoutSchema = {
  query: noQuery,
  body: z.object({
    ...otherIntent,
    version: z.literal(1).optional(),
    resultVersion: z.literal(1).optional(),
    payloadVersion: z.literal(1).optional(),
    schemaVersion: z.literal(1).optional(),
    commandId: z.string().uuid().transform((id) => id.toLowerCase()),
    cartItems: z.array(
      z.object({
        ...otherIntent,
        productId: z.string().uuid().transform((id) => id.toLowerCase()),
        quantity: z.number().int().min(1).max(2147483647),
        discountRate: z.number().min(0).max(100).optional().default(0),
      }),
    ).min(1, 'Cart must have at least one item'),
    paymentMethod: z.enum(['CASH', 'CARD', 'LINE_PAY', 'TRANSFER', 'OTHER']),
    // Optional split payments — if provided, must sum to totalAmount
    payments: z.array(paymentEntrySchema).optional(),
    orderDiscountAmount: z.number().min(0).optional().default(0),
    orderDiscountNote: z.string().optional(),
    customerId: z.string().uuid().transform((id) => id.toLowerCase()).optional(),
    shiftId: z.string().uuid().transform((id) => id.toLowerCase()),
    salesStaffId: z.string().uuid().transform((id) => id.toLowerCase()).optional(),
    adminPin: z.string().optional(),
  }),
};

export const packageLine = checkoutSchema.body.shape.cartItems.element.extend({
  packageRevisionId: z.uuid().transform(id => id.toLowerCase()).optional(),
  packageCount: z.number().int().min(1).max(2147483647).optional(),
}).refine(line => (line.packageRevisionId === undefined) === (line.packageCount === undefined), '包裝版本與包數須同時提供');

export const packageCheckoutSchema = {
  query: noQuery,
  body: checkoutSchema.body.omit({version:true, resultVersion:true, schemaVersion:true}).extend({
    payloadVersion: z.literal(2),
    cartItems: z.array(packageLine).min(1).refine(lines => lines.some(line => line.packageRevisionId), '須至少指定一個包裝版本'),
  }).strict(),
};
export const checkoutCommandQuerySchema = {
  query: noQuery,
  params: z.object({ commandId: z.string().uuid().transform((id) => id.toLowerCase()) }),
};

export const refundOrderSchema = {
  query: noQuery,
  params: z.object({ orderId: z.string().uuid().transform((id) => id.toLowerCase()) }),
  body: z.strictObject({ reason: z.string().trim().max(1000).optional() }),
};

// Only the POS confirmation uses this projection. The server keeps the
// complete stored legacy receipt, including the original order rows.
export const refundOrderResponse = z.object({
  success: z.literal(true),
  data: z.object({ id: refundOrderSchema.params.shape.orderId, status: z.literal('refunded') }),
});

export function readRefundOrder(raw: unknown, expectedOrderId: string) {
  for (const entry of [raw, (raw as { data?: unknown } | null)?.data]) {
    if (!entry || typeof entry !== 'object' || Reflect.get(entry, 'error') != null
        || ['version', 'payloadVersion', 'resultVersion', 'schemaVersion'].some(key =>
          Reflect.has(entry, key) && Reflect.get(entry, key) !== 1)) throw new Error('Unsupported refund result');
  }
  const response = refundOrderResponse.parse(raw);
  if (response.data.id !== expectedOrderId.toLowerCase()) throw new Error('Refund order mismatch');
  return response;
}
