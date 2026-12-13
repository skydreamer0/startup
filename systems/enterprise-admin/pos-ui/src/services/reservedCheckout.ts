import { readReservationPage, reservationDetail } from '../../../packages/contracts/src/v2/reservations';
import { reservedCheckoutSchema, reservedReceipt } from '../../../packages/contracts/src/v2/reserved-checkout';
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

export type ReservationLine = ReturnType<typeof readReservationPage>['items'][number];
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

export function parsePickupPage(data: unknown, scope: string, customerId: string, after?: string): PickupPage {
  // Auth middleware v1 enables only the tenant's primary store. Validate the
  // whole cursor window before filtering to this customer, including empty pages.
  const page = readReservationPage(data, { state: 'open', after });
  const { tenantId, storeId, actorId } = page.scope;
  if (tenantId !== storeId || scope !== tenantId + ':' + actorId || !uuid(customerId)) {
    throw Error('Invalid pickup scope');
  }
  if (!page.policy.canFulfill || !page.policy.canUpdate) throw Error('PICKUP_DENIED');
  return { items: page.items.filter(line => line.customerId === customerId), after: page.after };
}

export function matchesPickupDetail(raw: unknown, scope: string, selected: ReservationLine) {
  const detail = reservationDetail.safeParse(raw);
  if (!detail.success || selected.stockEligible !== true) return false;
  const [tenant] = scope.split(':');
  const { line, history: [latest] } = detail.data;
  return !!latest && line.id === selected.reservationId && line.tenantId === tenant && line.storeId === tenant
    && line.quantity === selected.quantity && line.productId === selected.productId && line.customerId === selected.customerId
    && line.stockLocationId === selected.stockLocationId && line.batchId === selected.batchId
    && latest.revision === selected.revision && latest.remaining === selected.remaining
    && latest.delivered === selected.delivered && latest.expiresAt === selected.expiresAt;
}

export function pickupBlock(line: ReservationLine) {
  if (line.due) return '已逾期，待釋放';
  if (!line.stockUnitLabel?.trim()) return '基本單位未確認';
  if (taipeiDate(line.batchExpiryDate) <= taipeiDate(Date.now())) return '批次已到期';
  if (line.stockEligible === undefined) return '舊版清單未核對庫位，暫停交付';
  if (!line.stockEligible) return '暫停交付，請核對批次、庫位與保留餘量';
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
  if (!reservedCheckoutSchema.body.safeParse(p).success || !exactKeys(p, ['payloadVersion', 'commandId', 'reservationId', 'expectedRevision', 'expectedAmount',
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
  const result = reservedReceipt.parse(raw);
  const receipt = parseCheckoutReceiptV1(result);
  const { payload: p, reserved: snapshot } = intent;
  const [tenant, actor] = snapshot.scope.split(':');
  const [line] = p.cartItems;
  const { reservation: r, items: [item] } = result;
  // The shared receipt checks the committed facts against one another.
  // The register independently matches the frozen, pre-submit expectation.
  if (result.tenantId !== tenant || result.customerId !== p.customerId || result.shiftId !== p.shiftId
      || result.salesStaffId !== actor || result.paymentMethod !== p.paymentMethod
      || tenderUnits([result.totalAmount]) !== tenderUnits([p.expectedAmount])
      || item.productId !== line.productId || item.quantity !== line.quantity
      || r.commandId !== p.commandId || r.reservationId !== p.reservationId
      || r.revision !== p.expectedRevision + 1 || r.expiresAt !== snapshot.expiresAt
      || r.remaining !== snapshot.remaining - line.quantity || r.delivered !== snapshot.delivered + line.quantity) {
    throw Error('Invalid reserved receipt');
  }
  return { ...receipt, reservation: { units: r.units, remaining: r.remaining, delivered: r.delivered } };
}
