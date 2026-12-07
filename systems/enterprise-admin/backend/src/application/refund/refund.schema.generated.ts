// Generated from packages/contracts/src/v2/refund.ts.
import { z } from 'zod';
import { parseCommandId } from '../../kernel/common/command-metadata.generated';
import { decimalPlaces, parseExactDecimal } from '../../kernel/common/exact-decimal.generated';

export const POLICY_VERSION = 'TEST_ONLY_V1';

const salePolicyVersion = z.union([z.literal(POLICY_VERSION), z.string().regex(/^RC1:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)]);
export const commandId = z.string().refine(value => {
  try { return parseCommandId(value) === value; } catch { return false; }
});
export const saleId = z.string().uuid().transform(id => id.toLowerCase());
export const refundBody = z.strictObject({
  payloadVersion: z.literal(2), commandId, expectedRevision: z.number().int().min(0).max(2_147_483_647),
  orderId: saleId, orderItemId: saleId, paymentId: saleId, policyVersion: salePolicyVersion,
  amount: z.string().max(13).refine(raw => {
    try { return parseExactDecimal(raw) !== '0' && !raw.startsWith('-') && raw.split('.')[0].length <= 8 && decimalPlaces(raw) <= 4; }
    catch { return false; }
  }),
  quantity: z.string().regex(/^[1-9][0-9]{0,9}(?![\s\S])/).refine(raw => Number(raw) <= 2147483647),
  reason: z.string().trim().min(1).max(1000),
  wholeOrder: z.literal(true).optional(),
});
export type RefundRequest = z.infer<typeof refundBody>;

const balance = z.string().refine(raw => {
  try { return !parseExactDecimal(raw).startsWith('-') && decimalPlaces(raw) <= 4; } catch { return false; }
});
const revision = z.int().nonnegative();
const unitCount = z.string().regex(/^(?:0|[1-9][0-9]{0,9})(?![\s\S])/);
export const refundOptionsResponse = z.object({
  success: z.literal(true), data: z.object({
    orderId: saleId, revision, policyVersion: salePolicyVersion, currency: z.literal('TWD'), remainingAmount: balance,
    lines: z.array(z.object({ orderItemId: saleId, productId: saleId, remainingQuantity: unitCount, remainingAmount: balance })),
    payments: z.array(z.object({ paymentId: saleId, method: z.string(), remainingAmount: balance })),
  }),
});
export const refundReceipt = z.object({
  refundId: saleId, shiftId: saleId.optional(), orderId: saleId, orderItemId: saleId, paymentId: saleId,
  amount: refundBody.shape.amount, quantity: refundBody.shape.quantity, method: z.string(), currency: z.literal('TWD'),
  remainingAmount: balance, revision, policyVersion: salePolicyVersion,
  lines: z.array(z.object({refundId:saleId, orderItemId:saleId, amount:refundBody.shape.amount, quantity:refundBody.shape.quantity})).min(1).optional(),
  occurredAt: z.iso.datetime({ precision: 3 }), businessDate: z.iso.date(),
});
export const refundCommandResponse = z.object({
  success: z.literal(true), data: z.discriminatedUnion('status', [
    z.object({ status: z.literal('UNKNOWN'), commandId }),
    z.object({ status: z.literal('SUCCEEDED'), commandId, resultVersion: z.literal(2),
      payloadHash: z.string().regex(/^[0-9a-f]{64}(?![\s\S])/), result: refundReceipt }),
  ]),
});
