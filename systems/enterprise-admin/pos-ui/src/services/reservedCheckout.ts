import { parseCheckoutReceiptV1 } from '../../../packages/contracts/src/v1/checkout-result';
import type { ActiveShift, CheckoutResult, PaymentMethod } from '@pharmasaas/types';
import { PAYMENT_LABELS } from '../constants';
import { humanAmount, tenderUnits } from './splitTenderAmounts';

export interface ReservedPayload {
  payloadVersion: 3;
  commandId: string;
  reservationId: string;
  expectedRevision: number;
  expectedAmount: string;
  shiftId: string;
  customerId: string;
  paymentMethod: PaymentMethod;
  cartItems: [{ productId: string; quantity: number; discountRate?: never; packageCount?: never; packageRevisionId?: never }];
}

// The original sale has no editable cart. Keep only the facts necessary to
// verify its receipt after a restart, never the lookup profile, lot or staff name.
export interface ReservedIntent {
  payload: ReservedPayload;
  reserved: { scope: string; remaining: number; delivered: number; expiresAt: string };
  status: 'pending' | 'unknown' | 'conflict';
}
export type PosReceipt = CheckoutResult & { reservation?: { units: number; remaining: number; delivered: number } };

export interface ReservationLine {
  reservationId: string;
  customerId: string;
  productId: string;
  sku: string;
  name: string;
  stockUnitLabel: string | null;
  unitPrice: string;
  batchId: string;
  batchNumber: string;
  batchExpiryDate: string;
  stockLocationId: string;
  locationCode: string;
  expiresAt: string;
  quantity: number;
  remaining: number;
  delivered: number;
  revision: number;
  due: boolean;
}
export interface PickupQuote {
  line: ReservationLine;
  quantity: number;
  total: bigint;
}
export interface PickupPage {
  items: ReservationLine[];
  after: string | null;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function exactKeys(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every(k => Object.hasOwnProperty.call(value, k));
}
function uuid(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}
function units(value: unknown, min = 1): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= 2_147_483_647;
}
function instant(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}
function amount(value: unknown): value is string {
  return typeof value === 'string' && /^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?$/.test(value);
}
function label(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
const taipei = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function taipeiDate(value: string | number) {
  return taipei.format(new Date(value));
}

export function ownsShift(shift: ActiveShift | null, scope: string, shiftId: string) {
  const [tenant, actor] = scope.split(':');
  return uuid(tenant) && uuid(actor) && uuid(shiftId) && shift?.id === shiftId
    && shift.status === 'OPEN' && shift.staff?.id === actor && instant(shift.openedAt)
    && taipeiDate(shift.openedAt) === taipeiDate(Date.now());
}

function parseLine(row: unknown): ReservationLine {
  if (!record(row) || ![row.reservationId, row.customerId, row.productId, row.batchId, row.stockLocationId].every(uuid)
      || ![row.sku, row.name, row.batchNumber, row.locationCode].every(label)
      || (row.stockUnitLabel !== null && typeof row.stockUnitLabel !== 'string')
      || !instant(row.expiresAt) || !instant(row.batchExpiryDate) || typeof row.due !== 'boolean'
      || !amount(row.unitPrice) || !units(row.quantity) || !units(row.remaining) || !units(row.delivered, 0)
      || row.remaining + row.delivered > row.quantity || !units(row.revision)) throw Error('Invalid reservation');
  const { reservationId, customerId, productId, sku, name, stockUnitLabel, unitPrice, batchId, batchNumber,
    batchExpiryDate, stockLocationId, locationCode, expiresAt, quantity, remaining, delivered, revision, due } = row;
  return { reservationId, customerId, productId, sku, name, stockUnitLabel, unitPrice, batchId, batchNumber,
    batchExpiryDate, stockLocationId, locationCode, expiresAt, quantity, remaining, delivered, revision, due } as ReservationLine;
}

export function parsePickupPage(data: unknown, scope: string, customerId: string, after?: string): PickupPage {
  // Auth middleware v1 enables only the tenant's primary store.
  if (!record(data) || !record(data.scope) || !uuid(data.scope.tenantId) || !uuid(data.scope.actorId)
      || data.scope.tenantId !== data.scope.storeId || scope !== data.scope.tenantId + ':' + data.scope.actorId
      || !uuid(customerId) || !record(data.policy) || !Array.isArray(data.items) || data.items.length > 25
      || !(data.after === null || uuid(data.after))) throw Error('Invalid pickup scope');
  if (data.policy.canFulfill !== true || data.policy.canUpdate !== true) throw Error('PICKUP_DENIED');
  const rows = data.items.map(parseLine);
  if (rows.some((row, i) => row.reservationId <= (i ? rows[i - 1].reservationId : after ?? ''))
      || (data.after && (rows.length !== 25 || rows[24].reservationId !== data.after))) throw Error('Invalid pickup page');
  return { items: rows.filter(line => line.customerId === customerId), after: data.after };
}

export function matchesPickupDetail(raw: unknown, scope: string, selected: ReservationLine) {
  if (!record(raw) || !record(raw.line) || !Array.isArray(raw.history) || !record(raw.history[0])) return false;
  const [tenant] = scope.split(':');
  const { line, history: [latest] } = raw;
  return line.id === selected.reservationId && line.tenantId === tenant && line.storeId === tenant
    && line.quantity === selected.quantity && line.productId === selected.productId && line.customerId === selected.customerId
    && line.stockLocationId === selected.stockLocationId && line.batchId === selected.batchId && line.disposition === 'RELEASED'
    && latest.tenantId === tenant && latest.storeId === tenant && latest.reservationId === selected.reservationId
    && latest.revision === selected.revision && latest.remaining === selected.remaining
    && latest.delivered === selected.delivered && latest.expiresAt === selected.expiresAt;
}

export function pickupBlock(line: ReservationLine) {
  if (line.due) return '已逾期，待釋放';
  if (!line.stockUnitLabel?.trim()) return '基本單位未確認';
  if (taipeiDate(line.batchExpiryDate) <= taipeiDate(Date.now())) return '批次已到期';
  if (Date.parse(line.expiresAt) <= Date.now()) return '請重新核對保留期限';
  if (tenderUnits([line.unitPrice]) === null) return '請核對商品單價';
  return null;
}

export function quotePickup(line: ReservationLine, raw: string): PickupQuote | null {
  if (pickupBlock(line) || !/^[1-9]\d{0,9}$/.test(raw)) return null;
  const quantity = Number(raw);
  if (!units(quantity) || quantity > line.remaining) return null;
  const total = tenderUnits([line.unitPrice])! * BigInt(quantity);
  return amount(humanAmount(total)) ? { line, quantity, total } : null;
}

export function readReservedIntent(value: unknown, scope: string): ReservedIntent {
  const invalid = () => Error('Invalid frozen pickup');
  if (!record(value) || !exactKeys(value, ['payload', 'reserved', 'status'])
      || !record(value.payload) || !record(value.reserved)
      || !['pending', 'unknown', 'conflict'].includes(String(value.status)) || typeof value.status !== 'string') throw invalid();
  const { payload: p, reserved: r } = value;
  if (!exactKeys(p, ['payloadVersion', 'commandId', 'reservationId', 'expectedRevision', 'expectedAmount',
        'shiftId', 'customerId', 'paymentMethod', 'cartItems'])
      || !exactKeys(r, ['scope', 'remaining', 'delivered', 'expiresAt']) || r.scope !== scope
      || scope.split(':').length !== 2 || !scope.split(':').every(uuid) || p.payloadVersion !== 3
      || ![p.commandId, p.reservationId, p.shiftId, p.customerId].every(uuid)
      || !units(p.expectedRevision) || !amount(p.expectedAmount) || tenderUnits([p.expectedAmount]) === null
      || typeof p.paymentMethod !== 'string' || !Object.keys(PAYMENT_LABELS).includes(p.paymentMethod)
      || !units(r.remaining) || !units(r.delivered, 0) || !instant(r.expiresAt)
      || !Array.isArray(p.cartItems) || p.cartItems.length !== 1) throw invalid();
  const line = p.cartItems[0];
  if (!record(line) || !exactKeys(line, ['quantity', 'productId']) || !uuid(line.productId)
      || !units(line.quantity) || line.quantity > r.remaining || !units(r.remaining + r.delivered)
      || tenderUnits([p.expectedAmount])! % BigInt(line.quantity) !== 0n) throw invalid();
  return value as unknown as ReservedIntent;
}

export function parseReservedReceipt(raw: unknown, intent: ReservedIntent): PosReceipt {
  const receipt = parseCheckoutReceiptV1(raw);
  const { payload: p, reserved: snapshot } = intent;
  const [tenant, actor] = snapshot.scope.split(':');
  const [line] = p.cartItems;
  const total = tenderUnits([p.expectedAmount]);
  const invalid = () => Error('Invalid reserved receipt');
  if (!record(raw) || !uuid(raw.id) || raw.tenantId !== tenant || raw.customerId !== p.customerId
      || raw.status !== 'completed' || raw.paymentStatus !== 'paid' || raw.shiftId !== p.shiftId
      || raw.salesStaffId !== actor || raw.paymentMethod !== p.paymentMethod
      || !amount(raw.discountAmount) || tenderUnits([raw.discountAmount]) !== 0n
      || !amount(raw.totalAmount) || tenderUnits([raw.totalAmount]) !== total
      || !Array.isArray(raw.items) || raw.items.length !== 1 || !Array.isArray(raw.payments) || raw.payments.length !== 1) throw invalid();
  const item = raw.items[0], payment = raw.payments[0], r = raw.reservation;
  if (!record(item) || !uuid(item.id) || item.orderId !== raw.id || item.productId !== line.productId
      || item.quantity !== line.quantity || !amount(item.unitPrice) || !amount(item.finalUnitPrice)
      || tenderUnits([item.unitPrice])! * BigInt(line.quantity) !== total
      || tenderUnits([item.finalUnitPrice]) !== tenderUnits([item.unitPrice])
      || item.discountRate !== 0
      || !record(payment) || !uuid(payment.id) || payment.orderId !== raw.id || payment.tenantId !== tenant
      || payment.method !== p.paymentMethod || !amount(payment.amount) || tenderUnits([payment.amount]) !== total
      || !record(r) || r.commandId !== p.commandId || r.reservationId !== p.reservationId || r.action !== 'FULFILL'
      || r.orderId !== raw.id || r.revision !== p.expectedRevision + 1 || r.expiresAt !== snapshot.expiresAt
      || r.units !== line.quantity || r.remaining !== snapshot.remaining - line.quantity
      || r.delivered !== snapshot.delivered + line.quantity) throw invalid();
  return { ...receipt, reservation: { units: r.units, remaining: r.remaining, delivered: r.delivered } };
}
