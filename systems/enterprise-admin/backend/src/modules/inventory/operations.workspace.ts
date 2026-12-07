import type { z } from 'zod';
import { AppError } from '../../lib/errors';
import { requireRequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { currentAccess } from '../../platform/access/capabilities';
import type { workspaceFilter } from './operations.schema';
import {activePolicy,policyOffice} from '../store-policy/repository';
import { releasePolicyEnabled } from './operations.service';

export async function stockWorkspace(input: z.infer<typeof workspaceFilter>, tokenPermissions: readonly string[]) {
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
    const locations = await tx.stockLocation.findMany({ where: { ...store, archivedAt: null }, orderBy: { code: 'asc' },
      select: { id: true, name: true, code: true } });
    const purchaseLines = await tx.purchaseLine.findMany({ where: byProduct, take: 100, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    const documentFilter = { ...store, purchaseLineId: { in: purchaseLines.map(line => line.id) } };
    const approvals = await tx.receiptApproval.findMany({ where: documentFilter, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    const deliveries = await tx.receiptDelivery.findMany({ where: documentFilter, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    const posted = new Set(deliveries.map(d => d.approvalId));
    const balances = await tx.stockBalance.findMany({ where: byProduct, take: 200, orderBy: { id: 'asc' } });
    const allocations = canSeeOrders ? await tx.saleBatchAllocation.findMany({ where: { tenantId, productId: input.productId,
      orderId: input.orderId, movement: store }, take: 100, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }) : [];
    const returns = canSeeOrders ? await tx.physicalReturn.findMany({ where: { ...byProduct,
      ...(input.orderId ? { allocationId: { in: allocations.map(a => a.id) } } : {}) }, take: 100, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }) : [];
    const removed=returns.length?await tx.inventoryTransaction.groupBy({by:['sourceId'],where:{...store,sourceType:'RETURN_DISPOSITION',sourceId:{in:returns.map(r=>r.id)}},_sum:{quantity:true}}):[];
    const disposed=new Map(removed.map(r=>[r.sourceId,-(r._sum.quantity??0)]));
    const canDisposeReturn=canSeeOrders&&canApprove&&!!await policyOffice(tx,scope)&&!!await activePolicy(tx,scope);
    const totals = await tx.physicalReturn.groupBy({ by: ['allocationId'],
      where: { ...store, allocationId: { in: allocations.map(a => a.id) } }, _sum: { quantity: true } });
    const returned = new Map(totals.map(r => [r.allocationId, r._sum.quantity ?? 0]));
    const ids = [...new Set([...allocations, ...balances].map(row => row.batchId).filter((id): id is string => !!id))];
    const batches = await tx.productBatch.findMany({ where: { ...store, id: { in: ids } }, select: { id: true, batchNumber: true, status: true, expiryDate: true } });
    const lots = new Map(batches.map(b => [b.id, b]));
    const costLayers = canSeeCost ? await tx.receiptCostLayer.findMany({ where: byProduct,
      take: 100, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }) : [];
    const movements = await tx.inventoryTransaction.findMany({ where: { ...byProduct,
      ...(canSeeOrders ? {} : { sourceType: { in: ['RECEIPT_DELIVERY', 'INITIAL_RECEIPT', 'LOT_STATUS_CHANGE', 'OPENING'] } }) },
    select: { id: true, type: true, tenantId: true, productId: true, stockLocationId: true, batchId: true, quantity: true, actorId: true,
      sourceType: true, sourceId: true, sourceRevision: true, commandId: true, reason: true, referenceId: true, createdAt: true },
    take: 100, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    const entries = await tx.stockEntry.findMany({ where: { ...store, movementId: { in: movements.map(m => m.id) } }, orderBy: { id: 'asc' } });
    return { scope: { tenantId, storeId, actorId }, locations, purchaseLines, approvals: approvals.map(a => ({ ...a,
      unitCost: canSeeCost ? a.unitCost.toFixed(4) : null, posted: posted.has(a.id) })), deliveries,
    balances: balances.map(b => ({ ...b, batchNumber: b.batchId ? lots.get(b.batchId)?.batchNumber ?? null : null,
      lotStatus: b.batchId ? lots.get(b.batchId)?.status ?? null : null, expiryDate: b.batchId ? lots.get(b.batchId)?.expiryDate ?? null : null })),
    allocations: allocations.map(a => ({ ...a, batchNumber: lots.get(a.batchId)?.batchNumber ?? null, returnedQuantity: returned.get(a.id) ?? 0 })),
    returns:returns.map(r=>({...r,disposedQuantity:disposed.get(r.id)??0})), costLayers: costLayers.map(c => ({ ...c, unitCost: c.unitCost.toFixed(4) })),
    movements: movements.map(m => ({ ...m, entries: entries.filter(e => e.movementId === m.id) })),
    policy: { canDisposeReturn,canInspectRelease: releasePolicyEnabled() && canApprove && canRelease, canReceive, canApprove, canRelease, canSeeCost, canSeeOrders } };
  });
}
