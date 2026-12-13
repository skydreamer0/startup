// Generated from packages/contracts/src/v2/refund.ts.
import { z } from 'zod';
import { parseCommandId } from '../../kernel/common/command-metadata.generated';
import { addExactDecimals, decimalPlaces, parseExactDecimal } from '../../kernel/common/exact-decimal.generated';

export const POLICY_VERSION = 'TEST_ONLY_V1';

const publishedPolicy = z.string().regex(/^RC1:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const salePolicyVersion = z.union([z.literal(POLICY_VERSION), publishedPolicy]);
export const commandId = z.string().refine(value => {
  try { return parseCommandId(value) === value; } catch { return false; }
});
export const saleId = z.string().uuid().transform(id => id.toLowerCase());
export const refundOriginalQuery = z.strictObject({ orderNumber: z.string().regex(/^POS-[0-9]{8}-[0-9]{5}$/) });
export const refundOptionsParams = z.object({ orderId: saleId });
export const refundCommandParams = z.object({ commandId });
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
export const refundFields = refundBody.omit({ commandId: true });

const balance = z.string().refine(raw => {
  try { return !parseExactDecimal(raw).startsWith('-') && decimalPlaces(raw) <= 4; } catch { return false; }
});
// This lookup is restricted to the exact printed number of a posted RC1
// walk-in sale. Decimal and date fields are already on the JSON wire.
const price = z.string().regex(/^(?:0|[1-9][0-9]{0,7})(?:\.[0-9]{1,4})?(?![\s\S])/);
export const refundOriginalResponse = z.object({
  success: z.literal(true),
  data: z.object({
    id: saleId, orderNumber: refundOriginalQuery.shape.orderNumber,
    status: z.literal('completed'), financePolicyVersion: publishedPolicy,
    totalAmount: price, discountAmount: price, paymentMethod: z.string().min(1),
    createdAt: z.iso.datetime({ precision: 3 }),
    items: z.array(z.object({
      id: saleId, productId: saleId, quantity: z.int().positive().max(2_147_483_647),
      unitPrice: price, finalUnitPrice: price.nullable(),
      product: z.object({ id: saleId, name: z.string(), sku: z.string() }),
    })).min(1),
  }),
});
const revision = z.int().nonnegative();
const unitCount = z.string().regex(/^(?:0|[1-9][0-9]{0,9})(?![\s\S])/).refine(raw => Number(raw) <= 2_147_483_647);
export const refundOptionsResponse = z.object({
  success: z.literal(true), data: z.object({
    orderId: saleId, revision, policyVersion: salePolicyVersion, currency: z.literal('TWD'), remainingAmount: balance,
    lines: z.array(z.object({ orderItemId: saleId, productId: saleId, remainingQuantity: unitCount, remainingAmount: balance })),
    payments: z.array(z.object({ paymentId: saleId, method: z.string().min(1), remainingAmount: balance })),
  }),
});
export const refundReceipt = z.object({
  refundId: saleId, shiftId: saleId.optional(), orderId: saleId, orderItemId: saleId, paymentId: saleId,
  amount: refundBody.shape.amount, quantity: refundBody.shape.quantity, method: z.string().min(1), currency: z.literal('TWD'),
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

// Older envelopes omit version metadata. Never infer compatibility from a
// successful HTTP status when an explicit version disagrees with this route.
function verifyVersions(raw: unknown) {
  if (!raw || typeof raw !== 'object') return;
  const record = raw as Record<string, unknown>;
  for (const key of ['version', 'schemaVersion', 'payloadVersion', 'resultVersion']) {
    if (record[key] !== undefined && record[key] !== 2) throw new Error('Unsupported refund version');
  }
}

function verifyEnvelope(raw: unknown) {
  if (raw && typeof raw === 'object' && Reflect.get(raw, 'error') != null) throw new Error('Inconsistent refund result');
  verifyVersions(raw);
  if (raw && typeof raw === 'object' && 'data' in raw) {
    verifyVersions(raw.data);
    if (raw.data && typeof raw.data === 'object' && 'result' in raw.data) verifyVersions(raw.data.result);
  }
}

export function readRefundOriginal(raw: unknown, orderNumber: string) {
  verifyEnvelope(raw);
  const response = refundOriginalResponse.parse(raw);
  const order = response.data;
  if (order.orderNumber !== orderNumber || order.items.some(item => item.product.id !== item.productId)
      || new Set(order.items.map(item => item.id)).size !== order.items.length) {
    throw new Error('Original receipt mismatch');
  }
  return response;
}

export function readRefundOptions(raw: unknown, orderId: string, policyVersion?: string | null) {
  verifyEnvelope(raw);
  const response = refundOptionsResponse.parse(raw);
  const data = response.data;
  if (data.orderId !== orderId.toLowerCase() || (policyVersion != null && data.policyVersion !== policyVersion)
      || new Set(data.lines.map(line => line.orderItemId)).size !== data.lines.length
      || new Set(data.payments.map(payment => payment.paymentId)).size !== data.payments.length) {
    throw new Error('Refund options mismatch');
  }
  return response;
}

// A GET can legitimately return UNKNOWN. It does not authorize a fresh key.
export function readRefundCommand(raw: unknown, expectedId: string) {
  verifyEnvelope(raw);
  const response = refundCommandResponse.parse(raw);
  if (response.data.commandId !== expectedId) throw new Error('Refund command mismatch');
  if (response.data.status === 'SUCCEEDED') {
    const result = response.data.result;
    const lines = result.lines;
    if (lines && (result.remainingAmount !== '0' || lines[0].orderItemId !== result.orderItemId
        || lines[0].refundId !== result.refundId || lines[0].quantity !== result.quantity
        || new Set(lines.map(line => line.orderItemId)).size !== lines.length
        || new Set(lines.map(line => line.refundId)).size !== lines.length
        || lines.reduce((sum, line) => addExactDecimals(sum, line.amount), '0') !== result.amount)) {
      throw new Error('Refund line mismatch');
    }
  }
  return response;
}

// Only a matching committed receipt can release the frozen browser command.
// The server owns the scope-bound hash. Do not reconstruct it from a UI scope.
export function readMatchingRefund(raw: unknown, original: unknown, orderId: string) {
  const request = refundBody.parse(original);
  const { data } = readRefundCommand(raw, request.commandId);
  if (request.orderId !== orderId.toLowerCase()) throw new Error('Refund order mismatch');
  if (data.status === 'UNKNOWN') return data;
  if (data.result.orderId !== request.orderId || data.result.policyVersion !== request.policyVersion
      || data.result.revision !== request.expectedRevision + (data.result.lines?.length ?? 1)
      || (request.wholeOrder === true) !== Boolean(data.result.lines)
      || data.result.amount !== request.amount || data.result.quantity !== request.quantity
      || data.result.orderItemId !== request.orderItemId || data.result.paymentId !== request.paymentId) {
    throw new Error('Refund receipt mismatch');
  }
  return data;
}
