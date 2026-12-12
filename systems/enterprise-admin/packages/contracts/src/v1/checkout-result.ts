import type { CheckoutCommandResult, CheckoutPayload, CheckoutResult } from '../../../types/src';

function record(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

function supported(raw: Record<string, unknown>, requestVersion?: number) {
  return raw.error == null && (raw.payloadVersion === undefined || raw.payloadVersion === (requestVersion ?? 1))
    && [raw.version, raw.schemaVersion, raw.resultVersion].every(version => version === undefined || version === 1);
}

export function checkoutResponseDataV1<T>(envelope: { success: boolean; data: T }, requestVersion?: number): T {
  if (!record(envelope) || envelope.success !== true || !supported(envelope, requestVersion)
      || !record(envelope.data) || !supported(envelope.data, requestVersion)) throw new Error('Invalid checkout response');
  return envelope.data;
}

function ordinaryReceipt(raw: unknown) {
  if (!record(raw) || ['reservation', 'reservationId', 'expectedRevision', 'expectedAmount'].some(key => key in raw)) {
    throw new Error('Different checkout route');
  }
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function amount(value: unknown): value is string | number {
  return typeof value === 'number' ? Number.isFinite(value) && value >= 0
    : typeof value === 'string' && /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?![\s\S])/.test(value);
}

export function parseCheckoutReceiptV1(raw: unknown, requestVersion?: number): CheckoutResult {
  if (!record(raw) || !supported(raw, requestVersion) || !nonempty(raw.id) || !nonempty(raw.orderNumber)
      || (raw.status !== undefined && raw.status !== 'completed')
      || (raw.paymentStatus !== undefined && raw.paymentStatus !== 'paid')
      || !amount(raw.totalAmount) || !nonempty(raw.paymentMethod) || !Array.isArray(raw.items) || !raw.items.length) {
    throw new Error('Invalid checkout receipt');
  }
  if (raw.payments !== undefined && (!Array.isArray(raw.payments) || !raw.payments.length
      || raw.payments.some(payment => !record(payment) || !supported(payment, requestVersion)
        || (payment.orderId !== undefined && payment.orderId !== raw.id)
        || (raw.tenantId !== undefined && payment.tenantId !== undefined && payment.tenantId !== raw.tenantId)
        || (payment.amount !== undefined && !amount(payment.amount))))) throw new Error('Invalid checkout payments');
  const items = raw.items.map((item: unknown) => {
    if (!record(item) || !supported(item, requestVersion) || !nonempty(item.productId) || (item.orderId !== undefined && item.orderId !== raw.id)
        || (raw.tenantId !== undefined && item.tenantId !== undefined && item.tenantId !== raw.tenantId)
        || typeof item.quantity !== 'number'
        || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || !amount(item.unitPrice) || !amount(item.finalUnitPrice)) {
      throw new Error('Invalid checkout receipt line');
    }
    return { productId: item.productId, quantity: item.quantity, unitPrice: item.unitPrice, finalUnitPrice: item.finalUnitPrice };
  });
  return { id: raw.id, orderNumber: raw.orderNumber, totalAmount: raw.totalAmount, paymentMethod: raw.paymentMethod, items };
}

export function readCheckoutSaleV1(raw: unknown, requestVersion: 1 | 2) {
  if (!record(raw) || raw.success !== true || !supported(raw, requestVersion)) throw new Error('Invalid checkout response');
  ordinaryReceipt(raw);
  ordinaryReceipt(raw.data);
  return { success: true as const, data: parseCheckoutReceiptV1(raw.data, requestVersion) };
}

// Command mismatch must never downgrade a known conflict to a retryable miss.
export class CheckoutResultConflict extends Error {}

export function readCheckoutCommandV1(raw: unknown, expectedId: string, requestVersion: 1 | 2) {
  if (!record(raw) || raw.success !== true || !supported(raw, requestVersion)
      || !record(raw.data) || !supported(raw.data, requestVersion)) throw new Error('Invalid checkout lookup');
  ordinaryReceipt(raw);
  ordinaryReceipt(raw.data);
  const value = raw.data;
  if (typeof value.commandId !== 'string' || value.commandId.toLowerCase() !== expectedId.toLowerCase()) {
    throw new CheckoutResultConflict('Different checkout command');
  }
  const commandId = value.commandId;
  let data: CheckoutCommandResult;
  if (value.status === 'UNKNOWN') {
    if (value.result !== undefined || value.payloadHash !== undefined) throw new CheckoutResultConflict('Ambiguous lookup');
    data = { commandId, status: 'UNKNOWN' };
  } else if (value.status === 'SUCCEEDED' && typeof value.payloadHash === 'string'
      && /^[a-f0-9]{64}(?![\s\S])/.test(value.payloadHash)) {
    ordinaryReceipt(value.result);
    data = { commandId, status: 'SUCCEEDED', payloadHash: value.payloadHash,
      result: parseCheckoutReceiptV1(value.result, requestVersion) };
  } else {
    throw new CheckoutResultConflict('Invalid checkout command status or digest');
  }
  return { success: true as const, data };
}

// PostgreSQL does not promise receipt row order. Compare individual sale lines
// with multiplicity, keeping distinct loose and reviewed-package quantities.
// Prices are assigned at posting. Never reconstruct them from the current cart.
export function verifyCheckoutLines(result: CheckoutResult, payload: Pick<CheckoutPayload, 'paymentMethod' | 'cartItems'>) {
  const lineKey = (line: { productId: string; quantity: number }) => JSON.stringify([line.productId.toLowerCase(), line.quantity]);
  const expected = payload.cartItems.map(lineKey).sort();
  const actual = result.items.map(lineKey).sort();
  if (result.paymentMethod !== payload.paymentMethod || expected.length !== actual.length
      || actual.some((key, index) => key !== expected[index])) throw new CheckoutResultConflict('Checkout receipt mismatch');
}
