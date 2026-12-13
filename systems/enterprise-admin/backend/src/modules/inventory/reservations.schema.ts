// Generated from packages/contracts/src/v2/reservations.ts.
import { z } from 'zod';

const uuid = z.uuid().transform(id => id.toLowerCase());
const units = z.int().positive().max(2_147_483_647);
const instant = z.iso.datetime({ precision: 3 });
const base = { commandId: uuid, reservationId: uuid, reason: z.string().trim().min(1).max(500) };
const change = { ...base, expectedRevision: units };

export const reservationCommand = z.discriminatedUnion('action', [
  z.strictObject({ ...base, action: z.literal('RESERVE'), customerId: uuid, productId: uuid,
    batchId: uuid, stockLocationId: uuid, quantity: units, expiresAt: instant }),
  z.strictObject({ ...change, action: z.literal('RENEW'), expiresAt: instant }),
  z.strictObject({ ...change, action: z.literal('RELEASE'), quantity: units }),
  z.strictObject({ ...change, action: z.literal('CANCEL') }),
  z.strictObject({ ...change, action: z.literal('EXPIRE') }),
  z.strictObject({ ...change, action: z.literal('ACK'), orderId: uuid }),
]);
export const reservationEmptyQuery = z.strictObject({});
export const reservationReplayParams = z.strictObject({ productId: uuid });
export const reservationParams = z.strictObject({ reservationId: uuid });
export const reservationCommandParams = z.strictObject({ commandId: uuid });
export const reservationCommandQuery = z.strictObject({
  action: z.enum(['RESERVE', 'RENEW', 'RELEASE', 'CANCEL', 'EXPIRE', 'ACK']),
});
export const reservationHistory = z.strictObject({
  beforeRevision: z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(units).optional(),
});
export const reservationFilter = z.strictObject({
  productId: uuid.optional(), after: uuid.optional(),
  state: z.enum(['open', 'due', 'all']).default('open'),
});
export type ReservationFilter = z.infer<typeof reservationFilter>;
export type ReservationCommand = z.infer<typeof reservationCommand>;

// The read model never carries Prisma rows through to either client. Public
// identifiers are already canonical; do not "fix" a different subject on read.
const id = z.uuid().regex(/^[a-f0-9-]+$/);
const count = z.int().min(0).max(2_147_483_647);
const stamp = z.iso.datetime({ precision: 3 });
const label = z.string().min(1);
const scope = z.object({ tenantId: id, storeId: id, actorId: id });
const rights = z.object({ canCreate: z.boolean(), canUpdate: z.boolean(), canFulfill: z.boolean() });
const selection = z.object({ state: z.enum(['open', 'due', 'all']), productId: id.nullable(), after: id.nullable() });
const summary = z.object({
  reservationId: id, customerId: id, productId: id, batchId: id, stockLocationId: id,
  sku: label, name: label, batchNumber: label, stockUnitLabel: z.string().nullable(), locationCode: label,
  unitPrice: z.string().regex(/^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?$/), batchExpiryDate: stamp,
  revision: units, quantity: units, remaining: count, delivered: count, expiresAt: stamp,
  due: z.boolean(), stockEligible: z.boolean(),
});
// checkoutResponseDataV1 in the original POS reader reserves schemaVersion,
// version and resultVersion for its existing transport. The observation
// version is additive; a v1 consumer can still open the original queue.
const queue = z.object({
  availabilityVersion: z.literal(2), observedAt: stamp, filter: selection,
  scope, policy: rights, items: z.array(summary).max(25), after: id.nullable(),
});

// The pre-guard response is read-only for delivery and extension purposes.
// Reject partial or future versions, including unversioned eligibility hints.
const legacy = queue.extend({
  availabilityVersion: z.undefined().optional(), observedAt: z.undefined().optional(), filter: z.undefined().optional(),
  items: z.array(summary.extend({ stockEligible: z.undefined().optional() })).max(25),
});
const taipeiDay = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
});
type Queue = z.infer<typeof queue> | z.infer<typeof legacy>;
function validPage(page: Queue, filter: z.infer<typeof selection>) {
  if (page.after && (page.items.length !== 25 || page.after !== page.items[24].reservationId)) return false;
  if (page.policy.canFulfill && !page.policy.canUpdate) return false;
  return page.items.every((item, index) => {
    const previous = index === 0 ? filter.after : page.items[index - 1].reservationId;
    if (previous && item.reservationId <= previous) return false;
    if (filter.productId && item.productId !== filter.productId) return false;
    if (filter.state !== 'all' && !item.remaining) return false;
    if (filter.state === 'due' && !item.due) return false;
    if (item.remaining + item.delivered > item.quantity || (!item.remaining && item.due)) return false;
    if (page.observedAt && item.due !== (item.remaining > 0 && item.expiresAt <= page.observedAt)) return false;
    if (page.observedAt && item.stockEligible) {
      if (![item.batchExpiryDate, page.observedAt].every(d => Number.isFinite(Date.parse(d)))) return false;
      if (taipeiDay.format(new Date(item.batchExpiryDate)) <= taipeiDay.format(new Date(page.observedAt))) return false;
    }
    return !item.stockEligible || (item.remaining > 0 && !item.due);
  });
}
export const currentReservationPage = queue.refine(page => validPage(page, page.filter));
export function readReservationPage(raw: unknown, request: ReservationFilter) {
  const { productId = null, state, after = null } = request;
  const transport = raw as Record<string, unknown> | null;
  for (const key of ['version', 'schemaVersion', 'resultVersion']) {
    if (transport?.[key] !== undefined && transport[key] !== 1) throw new Error('不支援的保留清單版本');
  }
  const page = z.union([currentReservationPage, legacy]).parse(raw);
  if (page.availabilityVersion === 2) {
    if (page.filter.productId !== productId || page.filter.state !== state || page.filter.after !== after) {
      throw new Error('保留清單與查詢條件不同');
    }
  } else if (!validPage(page, { productId, state, after })) {
    throw new Error('保留清單與查詢條件不同');
  }
  return page;
}

const event = z.object({
  reservationId: id, action: z.enum(['RESERVE', 'RENEW', 'RELEASE', 'CANCEL', 'EXPIRE', 'ACK', 'FULFILL']),
  revision: units, remaining: count, delivered: count, units: count, expiresAt: stamp, orderId: id.nullable(),
});
function consistent(row: z.infer<typeof event>) {
  const { action, orderId, units, revision, remaining, delivered } = row;
  return ((action === 'ACK' || action === 'FULFILL') === !!orderId)
    && ((action === 'ACK' || action === 'RENEW') === (units === 0))
    && ((action === 'RESERVE') === (revision === 1))
    && (action !== 'RESERVE' || (!delivered && remaining === units))
    && (action !== 'FULFILL' || delivered >= units)
    && (action !== 'ACK' || (delivered > 0 && revision >= 3))
    && (action !== 'RENEW' || remaining > 0)
    && ((action !== 'CANCEL' && action !== 'EXPIRE') || !remaining);
}
// FULFILL can only be a POS v3 fact. It never proves a stock command.
const stockEvent = event.extend({ action: reservationCommandQuery.shape.action });
export const reservationReceipt = stockEvent.refine(consistent);
export const reservationPosted = stockEvent.extend({ commandId: id }).refine(consistent);
export const reservationRecovered = z.discriminatedUnion('status', [
  z.object({ commandId: id, status: z.literal('UNKNOWN') }),
  z.object({ commandId: id, status: z.literal('SUCCEEDED'), resultVersion: z.literal(2),
    payloadHash: z.string().regex(/^[0-9a-f]{64}$/), result: reservationReceipt }),
]);

const store = { tenantId: id, storeId: id };
export const reservationDetail = z.object({
  line: z.object({ ...store, id, productId: id, batchId: id, stockLocationId: id,
    customerId: id, disposition: z.literal('RELEASED'), quantity: units }),
  history: z.array(event.extend({ ...store, occurredAt: stamp }).refine(consistent)).max(100),
  hasEarlier: z.boolean(), beforeRevision: units.nullable(),
}).refine(({ line, history, hasEarlier, beforeRevision }) => {
  const last = history[history.length - 1];
  if (hasEarlier ? history.length !== 100 || !last || last.revision !== beforeRevision || last.revision === 1
    : beforeRevision !== null || (last && last.revision !== 1)) return false;
  // Work from the oldest visible event forward. An acknowledgement can
  // refer to a delivery on an earlier page, never to a later revision.
  const deliveries = new Set<string>();
  const acknowledged = new Set<string>();
  for (let i = history.length - 1; i >= 0; i--) {
    const row = history[i], prior = history[i + 1];
    if (row.reservationId !== line.id || row.tenantId !== line.tenantId || row.storeId !== line.storeId
        || row.remaining + row.delivered > line.quantity || row.units > line.quantity
        || (row.action === 'RESERVE' && row.units !== line.quantity)) return false;
    if (prior && (row.revision !== prior.revision + 1
        || row.remaining !== prior.remaining - row.units
        || row.delivered !== prior.delivered + (row.action === 'FULFILL' ? row.units : 0)
        || (row.action === 'RENEW' ? row.expiresAt <= prior.expiresAt : row.expiresAt !== prior.expiresAt))) {
      return false;
    }
    if (row.orderId && row.action === 'FULFILL') {
      if (deliveries.has(row.orderId) || acknowledged.has(row.orderId)) return false;
      deliveries.add(row.orderId);
    }
    if (row.orderId && row.action === 'ACK') {
      if (acknowledged.has(row.orderId) || (!hasEarlier && !deliveries.has(row.orderId))) return false;
      acknowledged.add(row.orderId);
    }
  }
  return true;
});

const integerText = z.string().regex(/^(?:0|-?[1-9]\d*)$/);
export const reservationReplay = z.object({
  productId: id, matches: z.boolean(),
  rows: z.array(z.object({ balanceId: z.string().min(1), batchId: id.nullable(), stockLocationId: id.nullable(),
    stored: integerText, rebuilt: integerText, difference: integerText, trailMatches: z.boolean() })),
}).refine(({ matches, rows }) => matches === rows.every(row => row.difference === '0' && row.trailMatches)
  && rows.every(row => [row.stored, row.rebuilt, row.difference].every(n => integerText.safeParse(n).success)
    && BigInt(row.stored) - BigInt(row.rebuilt) === BigInt(row.difference))
  && rows.length === new Set(rows.map(row => row.balanceId)).size);
