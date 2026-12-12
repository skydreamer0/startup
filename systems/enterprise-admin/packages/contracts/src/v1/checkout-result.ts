import { receiptMoneyUnits } from './receipt-print';
import type { CheckoutCommandResult, CheckoutPayload, CheckoutResult, PaymentMethod } from '../../../types/src';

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

const tender = (value: unknown): value is PaymentMethod =>
  value === 'CASH' || value === 'CARD' || value === 'LINE_PAY' || value === 'TRANSFER' || value === 'OTHER';

function amount(value: unknown): value is string | number {
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  try { receiptMoneyUnits(value); return true; } catch { return false; }
}

export function parseCheckoutReceiptV1(raw: unknown, requestVersion?: number): CheckoutResult {
  if (!record(raw) || !supported(raw, requestVersion) || !nonempty(raw.id) || !nonempty(raw.orderNumber)
      || (raw.status !== undefined && raw.status !== 'completed')
      || (raw.paymentStatus !== undefined && raw.paymentStatus !== 'paid')
      || !amount(raw.totalAmount) || !tender(raw.paymentMethod) || !Array.isArray(raw.items) || !raw.items.length) {
    throw new Error('Invalid checkout receipt');
  }
  if (raw.payments !== undefined && (!Array.isArray(raw.payments) || !raw.payments.length
      || raw.payments.some(payment => !record(payment) || !supported(payment, requestVersion)
        || (payment.orderId !== undefined && payment.orderId !== raw.id)
        || (raw.tenantId !== undefined && payment.tenantId !== undefined && payment.tenantId !== raw.tenantId)
        || (payment.amount !== undefined && !amount(payment.amount))))) throw new Error('Invalid checkout payments');
  // The frozen command JSON stays unchanged. Project only the two display
  // fields, never payment IDs, customer data, or other nested objects. Some
  // early single-tender readers supplied just a method without an amount.
  const payments: NonNullable<CheckoutResult['payments']> = [];
  if (Array.isArray(raw.payments)) {
    const ids = new Set<string>();
    for (const row of raw.payments) {
      if (!tender(row.method)) throw new Error('Invalid payment method');
      if (row.id !== undefined) {
        if (!nonempty(row.id) || ids.has(row.id)) throw new Error('Invalid payment identity');
        ids.add(row.id);
      }
      if (row.amount === undefined && raw.payments.length === 1 && row.method === raw.paymentMethod) continue;
      if (!amount(row.amount)) throw new Error('Missing checkout payment');
      payments.push({ method: row.method, amount: row.amount });
    }
  }
  const items = raw.items.map((item: unknown) => {
    if (!record(item) || !supported(item, requestVersion) || !nonempty(item.productId) || (item.orderId !== undefined && item.orderId !== raw.id)
        || (raw.tenantId !== undefined && item.tenantId !== undefined && item.tenantId !== raw.tenantId)
        || typeof item.quantity !== 'number'
        || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 2_147_483_647 || !amount(item.unitPrice) || !amount(item.finalUnitPrice)) {
      throw new Error('Invalid checkout receipt line');
    }
    return { productId: item.productId, quantity: item.quantity, unitPrice: item.unitPrice, finalUnitPrice: item.finalUnitPrice };
  });
  return { id: raw.id, orderNumber: raw.orderNumber, totalAmount: raw.totalAmount, paymentMethod: raw.paymentMethod, items,
    ...(payments.length ? { payments } : {}) };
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

// Only compare an already-posted v1 intent. The old split dialog subtracted
// Numbers (e.g. 0.3 - 0.1), then wrote that exact number into the command.
// Match NUMERIC(12,4) using the decimal sent to Prisma, without changing the
// original payload or its hash. Receipt values themselves must already fit.
function requestedTenderUnits(value: number, version: 1 | 2 | undefined) {
  if (!Number.isFinite(value) || value < 0 || value > 99_999_999.9999) {
    throw new CheckoutResultConflict('Invalid requested tender');
  }
  if (amount(value)) return receiptMoneyUnits(value);
  if (version !== undefined && version !== 1) throw new CheckoutResultConflict('Invalid tender precision');
  // Below this bound String(number) may use exponential notation. All such
  // non-negative inputs are strictly below the smallest rounding midpoint.
  if (value < 0.000001) return 0n;
  const [whole, fraction] = String(value).split('.');
  if (!fraction || fraction.length < 5) throw new CheckoutResultConflict('Invalid decimal tender');
  return BigInt(whole + fraction.slice(0, 4)) + (fraction[4] >= '5' ? 1n : 0n);
}

// PostgreSQL does not promise receipt row order. Compare individual sale lines
// with multiplicity, keeping distinct loose and reviewed-package quantities.
// Prices are assigned at posting. Never reconstruct them from the current cart.
export function verifyCheckoutLines(result: CheckoutResult, payload: Pick<CheckoutPayload, 'paymentMethod' | 'cartItems' | 'payments' | 'payloadVersion'>) {
  if (!amount(result.totalAmount) || result.payments?.some(p => !amount(p.amount))) {
    throw new CheckoutResultConflict('Invalid checkout tender values');
  }
  if (payload.payments?.length) {
    const key = (method: string, units: bigint) => JSON.stringify([method, units.toString()]);
    const asked = payload.payments.map(p => key(p.method, requestedTenderUnits(p.amount, payload.payloadVersion))).sort();
    const paid = (result.payments ?? []).map(p => key(p.method, receiptMoneyUnits(p.amount))).sort();
    if (asked.length !== paid.length || asked.some((entry, i) => entry !== paid[i])) {
      throw new CheckoutResultConflict('Checkout payment mismatch');
    }
    // Legacy explicit tenders accepted a difference of at most 0.01.
    // Compare in the original 4-place units, with no floating point tolerance.
    const delta = (result.payments ?? []).reduce((sum, p) => sum + receiptMoneyUnits(p.amount), 0n)
      - receiptMoneyUnits(result.totalAmount);
    if (delta < -100n || delta > 100n) throw new CheckoutResultConflict('Unverified tender total');
  } else if (result.payments && (result.payments.length !== 1 || result.payments[0].method !== payload.paymentMethod
      || receiptMoneyUnits(result.payments[0].amount) !== receiptMoneyUnits(result.totalAmount))) {
    throw new CheckoutResultConflict('Unexpected checkout tender');
  }
  const lineKey = (line: { productId: string; quantity: number }) => JSON.stringify([line.productId.toLowerCase(), line.quantity]);
  const expected = payload.cartItems.map(lineKey).sort();
  const actual = result.items.map(lineKey).sort();
  if (result.paymentMethod !== payload.paymentMethod || expected.length !== actual.length
      || actual.some((key, index) => key !== expected[index])) throw new CheckoutResultConflict('Checkout receipt mismatch');
}
