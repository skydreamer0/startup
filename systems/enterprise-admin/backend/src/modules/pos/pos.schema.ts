import { z } from 'zod';

const paymentEntrySchema = z.object({
  method: z.enum(['CASH', 'CARD', 'LINE_PAY', 'TRANSFER', 'OTHER']),
  amount: z.number().min(0),
});

export const checkoutSchema = {
  body: z.object({
    version: z.literal(1).optional(),
    resultVersion: z.literal(1).optional(),
    payloadVersion: z.literal(1).optional(),
    schemaVersion: z.literal(1).optional(),
    commandId: z.string().uuid().transform((id) => id.toLowerCase()),
    cartItems: z.array(
      z.object({
        productId: z.string().uuid().transform((id) => id.toLowerCase()),
        quantity: z.number().int().min(1),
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

export const posProductsSchema = {
  query: z.object({
    q: z.string().optional(),
    categoryId: z.string().uuid().transform((id) => id.toLowerCase()).optional(),
    inStockOnly: z.enum(['true', 'false']).optional(),
  }),
};

export const customerLookupSchema = {
  query: z.object({
    q: z.string().trim().min(1),
  }),
};

export const customerRecommendationsSchema = {
  params: z.object({
    customerId: z.string().uuid().transform((id) => id.toLowerCase()),
  }),
};

const packageLine = checkoutSchema.body.shape.cartItems.element.extend({
  packageRevisionId: z.uuid().transform(id => id.toLowerCase()).optional(),
  packageCount: z.number().int().min(1).max(2147483647).optional(),
}).refine(line => (line.packageRevisionId === undefined) === (line.packageCount === undefined), '包裝版本與包數須同時提供');

export const packageCheckoutSchema = {
  body: checkoutSchema.body.omit({version:true, resultVersion:true, schemaVersion:true}).extend({
    payloadVersion: z.literal(2),
    cartItems: z.array(packageLine).min(1).refine(lines => lines.some(line => line.packageRevisionId), '須至少指定一個包裝版本'),
  }).strict(),
};
// Separate strict wire version. No guessed customer, package conversion, discount or tender.
export const reservedCheckoutSchema = {
  body: z.strictObject({
    payloadVersion: z.literal(3), commandId: checkoutSchema.body.shape.commandId,
    reservationId: checkoutSchema.body.shape.commandId,
    expectedRevision: z.int().positive().max(2_147_483_647),
    shiftId: checkoutSchema.body.shape.shiftId,
    customerId: checkoutSchema.body.shape.commandId,
    cartItems: z.array(z.strictObject({
      productId: checkoutSchema.body.shape.commandId, quantity: z.int().positive().max(2_147_483_647),
      discountRate: z.literal(0).default(0),
    })).length(1),
    paymentMethod: checkoutSchema.body.shape.paymentMethod,
    // Normalize insignificant zeroes before hashing, with no floating-point conversion.
    expectedAmount: z.string().regex(/^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?$/)
      .transform(value => value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value),
    orderDiscountAmount: z.literal(0).default(0),
  }),
};
type BaseSale = z.infer<typeof checkoutSchema.body>;
export type CheckoutDto = Omit<BaseSale,'payloadVersion'|'cartItems'> & {
  payloadVersion?: 1 | 2 | 3;
  reservationId?: string; expectedRevision?: number; expectedAmount?: string;
  cartItems: z.infer<typeof packageLine>[];
};

export const checkoutCommandQuerySchema = {
  params: z.object({ commandId: z.string().uuid().transform((id) => id.toLowerCase()) }),
};

export const refundOrderSchema = {
  params: z.object({ orderId: z.string().uuid().transform((id) => id.toLowerCase()) }),
  body: z.strictObject({ reason: z.string().trim().max(1000).optional() }),
};

export const createPosCustomerSchema = {
  body: z.object({
    phone: z.string().trim().min(1),
    name: z.string().trim().optional(),
  }),
};

export type CreatePosCustomerDto = z.infer<typeof createPosCustomerSchema.body>;
