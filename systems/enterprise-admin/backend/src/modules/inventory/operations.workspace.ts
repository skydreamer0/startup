import { AppError } from '../../lib/errors';
import { taipeiBusinessDay } from '../../lib/business-day';
import { requireRequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { currentAccess } from '../../platform/access/capabilities';
import { activePolicy, policyOffice } from '../store-policy/public';
import { releasePolicyEnabled } from './operations.service';
import {
  workspaceV2, workspaceLimit, balanceLimit, inventorySources, draftReference, type WorkspaceFilter,
} from './stock-workspace.generated';

const newest = () => [{ createdAt: 'desc' as const }, { id: 'desc' as const }];
function windowOf<T>(rows: T[], limit = workspaceLimit) {
  return { rows: rows.slice(0, limit), more: rows.length > limit };
}

export async function stockWorkspace(input: WorkspaceFilter, tokenPermissions: readonly string[]) {
  const scope = requireRequestScope();
  const { tenantId, storeId, actorId } = scope;
  const store = { tenantId, storeId };
  const byProduct = { ...store, productId: input.productId };
  return withScopedTransaction(scope, async tx => {
    const access = await currentAccess(tx, scope);
    const permissions = access.permissions.filter(p => tokenPermissions.includes(p));
    if (!permissions.includes('read:products')) throw new AppError(403, '查詢庫存需要 read:products');
    const canSeeOrders = permissions.includes('read:orders');
    const canReceive = permissions.includes('create:products');
    const canApprove = permissions.includes('update:products');
    const canSeeCost = canReceive || canApprove || permissions.includes('read:reports');
    const canRelease = permissions.includes('release:product_batches');
    if (input.orderId && !canSeeOrders) throw new AppError(403, '查詢原銷售需要 read:orders');
    const canDisposeReturn = canSeeOrders && canApprove && !!await policyOffice(tx, scope) && !!await activePolicy(tx, scope);
    const [clock] = await tx.$queryRaw<{ at: Date }[]>`SELECT transaction_timestamp() AS at`;
    const locations = await tx.stockLocation.findMany({
      where: { ...store, archivedAt: null }, orderBy: [{ code: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, code: true },
    });

    // The sentinel never contributes to children, posted flags or order history.
    const lines = windowOf(await tx.purchaseLine.findMany({
      where: byProduct, take: workspaceLimit + 1, orderBy: newest(),
      select: { id: true, productId: true, stockLocationId: true, orderedQuantity: true, deliveredQuantity: true, revision: true },
    }));
    const documentFilter = { ...store, purchaseLineId: { in: lines.rows.map(line => line.id) } };
    const approvals = await tx.receiptApproval.findMany({
      where: documentFilter, orderBy: newest(),
      select: { id: true, purchaseLineId: true, batchNumber: true, approvedBy: true,
        sourceRevision: true, delivered: true, unitCost: canSeeCost },
    });
    const deliveries = await tx.receiptDelivery.findMany({
      where: documentFilter, orderBy: newest(),
      select: { id: true, purchaseLineId: true, approvalId: true, movementId: true },
    });
    const posted = new Set(deliveries.map(d => d.approvalId));
    const balances = windowOf(await tx.stockBalance.findMany({
      where: byProduct, take: balanceLimit + 1, orderBy: { id: 'asc' },
      select: { id: true, tenantId: true, storeId: true, productId: true, batchId: true, stockLocationId: true,
        disposition: true, quantity: true, reserved: true },
    }), balanceLimit);

    const allocations = windowOf(canSeeOrders ? await tx.saleBatchAllocation.findMany({
      where: { ...byProduct, orderId: input.orderId, movement: store, order: store }, take: workspaceLimit + 1, orderBy: newest(),
      select: { id: true, orderId: true, productId: true, batchId: true, quantity: true },
    }) : []);
    const allocationIds = allocations.rows.map(a => a.id);
    const returns = windowOf(canSeeOrders ? await tx.physicalReturn.findMany({
      where: { ...byProduct, ...(input.orderId ? { allocationId: { in: allocationIds } } : {}) },
      take: workspaceLimit + 1, orderBy: newest(),
      select: { id: true, allocationId: true, productId: true, stockLocationId: true,
        batchId: true, quantity: true, releasedQuantity: true },
    }) : []);
    const removed = returns.rows.length ? await tx.inventoryTransaction.groupBy({
      by: ['sourceId'], where: { ...byProduct, sourceType: 'RETURN_DISPOSITION', sourceId: { in: returns.rows.map(r => r.id) } },
      _sum: { quantity: true },
    }) : [];
    const disposed = new Map(removed.map(r => [r.sourceId, -(r._sum.quantity ?? 0)]));
    // A visible allocation may already have returns outside the visible return window.
    const totals = allocationIds.length ? await tx.physicalReturn.groupBy({
      by: ['allocationId'], where: { ...byProduct, allocationId: { in: allocationIds } }, _sum: { quantity: true },
    }) : [];
    const returned = new Map(totals.map(r => [r.allocationId, r._sum.quantity ?? 0]));
    const ids = new Set([...allocations.rows, ...balances.rows].map(row => row.batchId).filter((id): id is string => !!id));
    const batches = await tx.productBatch.findMany({
      where: { ...byProduct, id: { in: [...ids] } },
      select: { id: true, productId: true, batchNumber: true, status: true, expiryDate: true },
    });
    const lots = new Map(batches.map(b => [b.id, b]));
    const lookup = (row: { batchId: string | null; productId: string }) => {
      const lot = row.batchId ? lots.get(row.batchId) : undefined;
      return lot?.productId === row.productId ? lot : undefined;
    };
    const costLayers = windowOf(canSeeCost ? await tx.receiptCostLayer.findMany({
      where: byProduct, take: workspaceLimit + 1, orderBy: newest(),
      select: { id: true, productId: true, batchId: true, stockLocationId: true, movementId: true, quantity: true, unitCost: true },
    }) : []);
    const movements = windowOf(await tx.inventoryTransaction.findMany({
      where: { ...byProduct, ...(canSeeOrders ? {} : { sourceType: { in: [...inventorySources] } }) },
      take: workspaceLimit + 1, orderBy: newest(),
      select: { id: true, productId: true, type: true, sourceType: true, sourceId: true, quantity: true },
    }));
    const entries = await tx.stockEntry.findMany({
      where: { ...byProduct, movementId: { in: movements.rows.map(m => m.id) } }, orderBy: { id: 'asc' },
      select: { id: true, movementId: true, batchId: true, stockLocationId: true, disposition: true, delta: true },
    });

    // Projection at both boundaries. A future Prisma column must never expand
    // this public read. Only an owner's validated rd1 link can identify a draft.
    const result = workspaceV2.safeParse({
      schemaVersion: 2, observedAt: clock.at.toISOString(), filter: { productId: input.productId ?? null, orderId: input.orderId ?? null },
      scope, locations, policy: { canDisposeReturn, canInspectRelease: releasePolicyEnabled() && canApprove && canRelease,
        canReceive, canApprove, canRelease, canSeeCost, canSeeOrders },
      hasMore: { purchaseLines: lines.more, balances: balances.more, allocations: allocations.more,
        returns: returns.more, costLayers: costLayers.more, movements: movements.more },
      purchaseLines: lines.rows, deliveries,
      approvals: approvals.map(a => ({
        id: a.id, purchaseLineId: a.purchaseLineId, batchNumber: a.batchNumber, delivered: a.delivered, posted: posted.has(a.id),
        sourceRevision: a.approvedBy === actorId ? draftReference.safeParse(a.sourceRevision).data : undefined,
        unitCost: canSeeCost ? a.unitCost.toFixed(4) : null,
      })),
      balances: balances.rows.map(b => {
        const lot = lookup(b);
        return {
          id: b.id, tenantId: b.tenantId, storeId: b.storeId, productId: b.productId, batchId: b.batchId, stockLocationId: b.stockLocationId,
          disposition: b.disposition, quantity: b.quantity, reserved: b.reserved,
          batchNumber: lot?.batchNumber ?? null, lotStatus: lot?.status ?? null, expiryDate: lot?.expiryDate.toISOString() ?? null,
          expiryDay: lot ? taipeiBusinessDay(lot.expiryDate).date : null,
        };
      }),
      allocations: allocations.rows.map(a => ({
        id: a.id, orderId: a.orderId, productId: a.productId, batchId: a.batchId, quantity: a.quantity,
        batchNumber: lookup(a)?.batchNumber ?? null, returnedQuantity: returned.get(a.id) ?? 0,
      })),
      returns: returns.rows.map(r => ({
        id: r.id, allocationId: r.allocationId, productId: r.productId, stockLocationId: r.stockLocationId, batchId: r.batchId,
        quantity: r.quantity, releasedQuantity: r.releasedQuantity, disposedQuantity: disposed.get(r.id) ?? 0,
      })),
      costLayers: costLayers.rows.map(c => ({
        id: c.id, productId: c.productId, batchId: c.batchId, stockLocationId: c.stockLocationId,
        movementId: c.movementId, quantity: c.quantity, unitCost: c.unitCost.toFixed(4),
      })),
      movements: movements.rows.map(m => ({
        id: m.id, productId: m.productId, type: m.type, sourceType: m.sourceType, sourceId: m.sourceId, quantity: m.quantity,
        entries: entries.filter(e => e.movementId === m.id),
      })),
    });
    if (!result.success) throw new AppError(500, '庫存資料無法核對，請稍後重查。', 'WORKSPACE_INCONSISTENT');
    return result.data;
  }, 'RepeatableRead');
}
