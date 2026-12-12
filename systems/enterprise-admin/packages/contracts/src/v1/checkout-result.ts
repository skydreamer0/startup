import type { CheckoutResult } from '../../../types/src';

function record(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

function supported(raw: Record<string, unknown>) {
  return [raw.version, raw.schemaVersion, raw.resultVersion].every(version => version === undefined || version === 1);
}

export function checkoutResponseDataV1<T>(envelope: { success: boolean; data: T }): T {
  if (!record(envelope) || envelope.success !== true || !supported(envelope)
      || !record(envelope.data) || !supported(envelope.data)) throw new Error('Invalid checkout response');
  return envelope.data;
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function amount(value: unknown): value is string | number {
  return typeof value === 'number' ? Number.isFinite(value) && value >= 0
    : typeof value === 'string' && /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?![\s\S])/.test(value);
}

export function parseCheckoutReceiptV1(raw: unknown): CheckoutResult {
  if (!record(raw) || !supported(raw) || !nonempty(raw.id) || !nonempty(raw.orderNumber)
      || !amount(raw.totalAmount) || !nonempty(raw.paymentMethod) || !Array.isArray(raw.items) || !raw.items.length) {
    throw new Error('Invalid checkout receipt');
  }
  const items = raw.items.map((item: unknown) => {
    if (!record(item) || !nonempty(item.productId) || typeof item.quantity !== 'number'
        || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || !amount(item.unitPrice) || !amount(item.finalUnitPrice)) {
      throw new Error('Invalid checkout receipt line');
    }
    return { productId: item.productId, quantity: item.quantity, unitPrice: item.unitPrice, finalUnitPrice: item.finalUnitPrice };
  });
  return { id: raw.id, orderNumber: raw.orderNumber, totalAmount: raw.totalAmount, paymentMethod: raw.paymentMethod, items };
}

// Command mismatch must never downgrade a known conflict to a retryable miss.
export class CheckoutResultConflict extends Error {}
