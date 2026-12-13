// Generated from packages/contracts/src/v2/stock-workspace.ts.
import { z } from 'zod';

// Public read model. A pre-version response is a separate input, never a
// fallback for a malformed or newer version. Posting commands stay independent.
export const workspaceId = z.uuid();
const queryId = workspaceId.toLowerCase().optional();
export const workspaceFilter = z.strictObject({ productId: queryId, orderId: queryId });
export type WorkspaceFilter = z.infer<typeof workspaceFilter>;
export const workspaceLimit = 100;
export const balanceLimit = 200;
export const inventorySources = ['RECEIPT_DELIVERY', 'INITIAL_RECEIPT', 'LOT_STATUS_CHANGE', 'OPENING'] as const;

// Some historical keys are opaque text. Only filter inputs are necessarily UUIDs.
const id = z.string().min(1);
const qty = z.int32().nonnegative();
const instant = z.iso.datetime({ precision: 3 });
const price = z.string().regex(/^(?:0|[1-9]\d{0,7})\.\d{4}(?![\s\S])/);
const status = z.enum(['RELEASED', 'QUARANTINE', 'BLOCKED']);
const scope = z.object({ tenantId: id, storeId: id, actorId: id });
const location = z.object({ id, code: id, name: z.string() });
const line = z.object({ id, productId: id, stockLocationId: id, orderedQuantity: qty, deliveredQuantity: qty, revision: qty.positive() });
export const draftReference = z.string().regex(/^rd1:[a-f0-9-]{36}:[a-f0-9-]{36}:[1-9]\d{0,9}(?![\s\S])/).refine(value => {
  const [, draft, row, revision] = value.split(':');
  return workspaceId.safeParse(draft).success && workspaceId.safeParse(row).success && Number(revision) <= 2147483647;
});
const approval = z.object({
  id, purchaseLineId: id, batchNumber: id, sourceRevision: draftReference.optional(),
  delivered: qty, posted: z.boolean(), unitCost: price.nullable(),
});
const delivery = z.object({ id, purchaseLineId: id, approvalId: id, movementId: id.nullable() });
const balance = z.object({
  id, tenantId: id, storeId: id, productId: id, batchId: id.nullable(), batchNumber: z.string().nullable(),
  stockLocationId: id.nullable(), disposition: status, lotStatus: status.nullable(), expiryDate: instant.nullable(), expiryDay: z.iso.date().nullable(),
  quantity: qty, reserved: qty,
});
const allocation = z.object({
  id, orderId: id, productId: id, batchId: id, batchNumber: id.nullable(), quantity: qty, returnedQuantity: qty,
});
const physicalReturn = z.object({
  id, allocationId: id, productId: id, batchId: id.nullable(), stockLocationId: id,
  quantity: qty, releasedQuantity: qty, disposedQuantity: qty,
});
const cost = z.object({
  id, productId: id, batchId: id, stockLocationId: id.nullable(), movementId: id, quantity: qty, unitCost: price,
});
const entry = z.object({
  id, movementId: id, batchId: id.nullable(), stockLocationId: id.nullable(), disposition: status, delta: z.int32(),
});
const movement = z.object({
  id, sourceType: z.string().nullable(), sourceId: z.string().nullable(), quantity: z.int32(), type: id,
  productId: id, entries: z.array(entry),
});
const policy = z.object({
  canDisposeReturn: z.boolean(), canInspectRelease: z.boolean(), canReceive: z.boolean(), canApprove: z.boolean(),
  canRelease: z.boolean(), canSeeCost: z.boolean(), canSeeOrders: z.boolean(),
});
const hasMore = z.object({
  purchaseLines: z.boolean(), balances: z.boolean(), allocations: z.boolean(),
  returns: z.boolean(), costLayers: z.boolean(), movements: z.boolean(),
});
const current = z.object({
  schemaVersion: z.literal(2), observedAt: instant,
  filter: z.object({ productId: workspaceId.nullable(), orderId: workspaceId.nullable() }),
  scope, policy, hasMore, locations: z.array(location),
  purchaseLines: z.array(line).max(workspaceLimit), approvals: z.array(approval), deliveries: z.array(delivery),
  balances: z.array(balance).max(balanceLimit), allocations: z.array(allocation).max(workspaceLimit),
  returns: z.array(physicalReturn).max(workspaceLimit), costLayers: z.array(cost).max(workspaceLimit),
  movements: z.array(movement).max(workspaceLimit),
});

const absent = z.never().optional();
const legacy = current.extend({
  schemaVersion: absent, observedAt: absent, filter: absent, hasMore: absent,
  policy: policy.partial({ canDisposeReturn: true }),
  locations: z.array(location.partial({ code: true })),
  approvals: z.array(approval.partial({ unitCost: true }).extend({
    // A legacy response includes arbitrary manual notes here. Retain only the
    // identifier used by the signed-in actor's private draft reader.
    approvedBy: id.optional(), sourceRevision: id.optional(),
  })),
  deliveries: z.array(delivery).optional(),
  // Unversioned peers never established a trusted calendar day. Strip any
  // such extra field before exposing the row, even if it looks like a date.
  balances: z.array(balance.omit({ expiryDay: true }).partial({
    id: true, tenantId: true, storeId: true, lotStatus: true, expiryDate: true,
  })).max(balanceLimit),
  returns: z.array(physicalReturn.partial({ disposedQuantity: true })).max(workspaceLimit),
  costLayers: z.array(cost.extend({ unitCost: price.nullish() })).max(workspaceLimit),
  movements: z.array(movement.partial({ productId: true, entries: true })).max(workspaceLimit),
}).transform(data => ({
  ...data,
  approvals: data.approvals.map(({ approvedBy, sourceRevision, ...row }) => ({
    ...row, sourceRevision: approvedBy && approvedBy !== data.scope.actorId ? undefined : draftReference.safeParse(sourceRevision).data,
  })),
}));

export type StockWorkspace = z.infer<typeof current> | z.infer<typeof legacy>;

// Check the redundant display field against the original instant on both
// endpoints. Use the IANA calendar, including historical offset changes.
const taipei = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Taipei', calendar: 'gregory', numberingSystem: 'latn',
  year: 'numeric', month: '2-digit', day: '2-digit',
});
function consistentLot(row: z.infer<typeof balance>) {
  const { batchId, batchNumber, lotStatus, expiryDate, expiryDay } = row;
  if (!lotStatus) return batchNumber === null && expiryDate === null && expiryDay === null;
  if (!batchId || batchNumber === null || !expiryDate || !expiryDay) return false;
  const ms = Date.parse(expiryDate);
  if (!Number.isFinite(ms)) return false;
  const parts = taipei.formatToParts(ms);
  const field = (type: string) => parts.find(part => part.type === type)?.value;
  return expiryDay === [field('year')?.padStart(4, '0'), field('month'), field('day')].join('-');
}

function consistent(data: StockWorkspace, filter: WorkspaceFilter) {
  const { policy: rights, scope, hasMore: more } = data;
  if (more && Object.entries(more).some(([key, truncated]) =>
    truncated && data[key as keyof typeof more].length !== (key === 'balances' ? balanceLimit : workspaceLimit))) return false;
  if (!rights.canSeeCost && (data.costLayers.length || data.approvals.some(a => a.unitCost != null))) return false;
  if (!rights.canSeeOrders && (filter.orderId || data.allocations.length || data.returns.length ||
    data.movements.some(m => !inventorySources.some(source => source === m.sourceType)))) return false;
  if (data.schemaVersion === 2 && (!data.balances.every(consistentLot)
    || data.approvals.some(a => (a.unitCost !== null) !== rights.canSeeCost))) return false;
  const lines = new Set(data.purchaseLines.map(p => p.id));
  const deliveries = new Map(data.deliveries?.map(d => [d.approvalId, d]));
  const allocations = new Set(data.allocations.map(a => a.id));
  const selected = (row: { productId?: string }) => !filter.productId || row.productId === filter.productId;
  for (const rows of [data.locations, data.purchaseLines, data.approvals, data.deliveries ?? [],
    data.balances, data.allocations, data.returns, data.costLayers, data.movements]) {
    const ids = rows.flatMap(r => r.id === undefined ? [] : [r.id]);
    if (new Set(ids).size !== ids.length) return false;
  }
  return data.purchaseLines.every(p => selected(p) && p.deliveredQuantity <= p.orderedQuantity)
    && data.approvals.every(a => lines.has(a.purchaseLineId) && (!data.deliveries || (a.posted === deliveries.has(a.id)
      && (!a.posted || deliveries.get(a.id)?.purchaseLineId === a.purchaseLineId))))
    && (!data.deliveries || (deliveries.size === data.deliveries.length && deliveries.size === data.approvals.filter(a => a.posted).length))
    && data.balances.every(b => selected(b) && b.reserved <= b.quantity
      && (b.tenantId === undefined || b.tenantId === scope.tenantId) && (b.storeId === undefined || b.storeId === scope.storeId))
    && data.allocations.every(a => selected(a) && a.returnedQuantity <= a.quantity && (!filter.orderId || a.orderId === filter.orderId))
    && data.returns.every(r => selected(r) && r.releasedQuantity + (r.disposedQuantity ?? 0) <= r.quantity && (!filter.orderId || allocations.has(r.allocationId)))
    && data.costLayers.every(selected)
    && data.movements.every(m => (!m.productId || selected(m)) && (!m.entries || m.entries.every(e => e.movementId === m.id)));
}

export const workspaceV2 = current.refine(data => consistent(data, {
  productId: data.filter.productId ?? undefined, orderId: data.filter.orderId ?? undefined,
}));
export const workspaceResponse = z.object({ success: z.literal(true), data: workspaceV2 });
export const stockWorkspace = z.union([workspaceV2, legacy.refine(data => consistent(data, {}))]);

/** Consume only a successful response for this read. Never clear a pending command here. */
export function readStockWorkspace(value: unknown, actorId: string, requested: WorkspaceFilter, tenantId?: string): StockWorkspace {
  const { data } = z.object({ success: z.literal(true), data: stockWorkspace }).parse(value);
  const filter = workspaceFilter.parse(requested);
  if (data.scope.actorId !== actorId || (tenantId && data.scope.tenantId !== tenantId)
    || data.scope.storeId !== data.scope.tenantId // Current admin HTTP contract is primary-store only.
    || (data.filter ? data.filter.productId !== (filter.productId ?? null) || data.filter.orderId !== (filter.orderId ?? null)
      : !consistent(data, filter))) throw new Error('庫存範圍或篩選條件已變更。');
  return data;
}
