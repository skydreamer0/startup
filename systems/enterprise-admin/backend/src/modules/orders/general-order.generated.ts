// Generated from packages/contracts/src/v2/general-order.ts.
import { z } from 'zod';
import { scaledInteger } from '../../kernel/common/exact-decimal.generated';

// This command creates an unpaid, inventory-debiting general order. It is
// separate from a POS payment, any refund and the legacy unkeyed POST.
export const generalOrderKind = 'GENERAL_ORDER_CREATE';
const key = z.string().min(1);
const unitPrice = z.string().regex(/^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?(?![\s\S])/);
const id = z.uuid().regex(/^[0-9a-f-]{36}(?![\s\S])/);
export const generalOrderScope = z.strictObject({ tenantId: key, storeId: key, actorId: key });
export const generalOrderParams = z.strictObject({ commandId: id });
export const generalOrderIntent = z.strictObject({
  customerId: key,
  items: z.array(z.strictObject({
    productId: key, quantity: z.int().positive().max(2_147_483_647), expectedUnitPrice: unitPrice,
  })).min(1),
  shippingAddress: z.string().optional(),
});
const identity = {
  commandId: id, payloadVersion: z.literal(2), expectedRevision: z.literal(0), scope: generalOrderScope,
};
export const generalOrderCommand = z.strictObject({ ...identity, payload: generalOrderIntent });
// Only this strict acknowledgement is stored and replayed. The real order
// retains the reviewed delivery details. Re-fetch those under current grants.
export const generalOrderReceipt = z.strictObject({
  id: key, status: z.literal('pending'), paymentStatus: z.literal('unpaid'),
  totalAmount: z.string().regex(/^(?:0|[1-9]\d{0,7})(?![\s\S])/), lineCount: z.int().positive(),
});
const receipt = z.strictObject({
  ...identity, status: z.literal('SUCCEEDED'), resultVersion: z.literal(2),
  payloadHash: z.string().regex(/^[a-f0-9]{64}(?![\s\S])/), result: generalOrderReceipt,
});
const unknown = z.strictObject({ ...identity, resultVersion: z.literal(2), status: z.literal('UNKNOWN') });
export const generalOrderPosted = z.strictObject({ success: z.literal(true), data: receipt });
export const generalOrderRead = z.strictObject({
  success: z.literal(true), data: z.discriminatedUnion('status', [receipt, unknown]),
});
export type GeneralOrderCommand = z.infer<typeof generalOrderCommand>;
export type GeneralOrderIntent = z.infer<typeof generalOrderIntent>;
export type GeneralOrderScope = z.infer<typeof generalOrderScope>;
export type GeneralOrderResult = z.infer<typeof receipt>;

export function sameOrderScope(a: GeneralOrderScope, b: GeneralOrderScope) {
  return a.actorId === b.actorId && a.storeId === b.storeId && a.tenantId === b.tenantId;
}

// Check the exact expected amount even when a transport returns a syntactically
// valid receipt. The current CRM aggregate can represent whole totals only.
export function quotedOrderTotal(payload: GeneralOrderIntent) {
  let units = 0n;
  for (const row of payload.items) {
    const [integer, fraction = ''] = unitPrice.parse(row.expectedUnitPrice).split('.');
    // unitPrice bounds the fractional part to four digits. Trim with a single
    // bounded scan without regular-expression backtracking.
    let end = fraction.length;
    while (end > 0 && fraction.charCodeAt(end - 1) === 48) end--;
    const significant = fraction.slice(0, end);
    const canonical = integer + (significant ? '.' + significant : '');
    units += scaledInteger(canonical, 4) * BigInt(row.quantity);
  }
  if (units % 10_000n || units >= 1_000_000_000_000n) {
    throw new Error('一般訂單總額超出可精確累計的範圍');
  }
  return (units / 10_000n).toString();
}
