import { requireDispositionOffice } from './disposition-policy';
import { appendReceiptPosted } from '../../platform/events/receipt-posted';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { z } from 'zod';
import { AppError } from '../../lib/errors';
import { InventoryPostingService } from '../../lib/inventory-posting';
import { saleExpiryCutoff } from '../../lib/batch-expiry';
import { activeLocationIds } from '../../lib/eligible-stock';
import { rethrowStockPostingError } from '../../lib/stock-posting-error';
import { requireRequestScope } from '../../platform/access/request-context';
import {
  executeScopedCommand, type CommandTransaction, type CommandScope, type CommandResultAssertion,
} from '../../platform/commands/unit-of-work';
import { resolvePackagePostingSnapshot } from '../catalog/public';
import { checkReceiptSource } from './receipt-source';
import { assertApprovalReceipt, assertDeliveryReceipt } from './receipt-command-proof';
import * as schemas from './operations.schema';

export const releasePolicyEnabled = () => process.env.NODE_ENV === 'test'
  && process.env.PHARMACY_RETURN_RELEASE_POLICY === 'TEST_ONLY_D05_V1';

type Context = { tx: CommandTransaction; scope: CommandScope };

function operation<T extends { commandId: string }, R extends Prisma.InputJsonObject>(kind: string,
  capability: string | readonly string[], input: T, work: (ctx: Context) => Promise<R>, expectedRevision = 0,
  assertCommandResult?: CommandResultAssertion) {
  const scope = requireRequestScope();
  const { commandId, ...payload } = input;
  return executeScopedCommand({ scope, capability, kind, commandId, expectedRevision, assertCommandResult,
    assertReceiptAccess: kind === 'RETURN_DISPOSITION' ? requireDispositionOffice : undefined,
    payloadVersion: 2, resultVersion: 2, payload: payload as Prisma.InputJsonObject },
  tx => work({ tx, scope })).then(receipt => ({ ...receipt.result, commandId: receipt.commandId })).catch(rethrowStockPostingError);
}
const keys = ({ tenantId, storeId }: CommandScope) => ({ tenantId, storeId });

async function requireLocation({ tx, scope }: Context, stockLocationId: string) {
  const bins = await activeLocationIds(tx, scope, [stockLocationId]);
  if (!bins.has(stockLocationId)) throw new AppError(404, '找不到此門店的有效庫位');
}

async function receiptPackage({ tx, scope }: Context, productId: string, delivered: number,
  revisionId?: string | null, count?: number | null) {
  if (!revisionId && count == null) return;
  if (!revisionId || count == null) throw new AppError(409, '請確認收貨包裝版本及包數', 'RECEIPT_PACKAGE_UNKNOWN');
  const snapshot = await resolvePackagePostingSnapshot(tx, scope, { productId, packageRevisionId: revisionId, packageCount: count });
  if (snapshot.quantity !== delivered) throw new AppError(409, '包數換算與實到基本單位數不符', 'RECEIPT_PACKAGE_MISMATCH');
  return { packageCount: count, unitsPerPackage: snapshot.unitsPerPackage, stockUnitAtReceipt: snapshot.stockUnitAtSale };
}

export function createPurchaseLine(input: z.infer<typeof schemas.purchaseLine>) {
  return operation('PURCHASE_LINE', 'create:products', input, async ctx => {
    const { tx, scope } = ctx;
    await requireLocation(ctx, input.stockLocationId);
    if (!await tx.product.findFirst({ where: { id: input.productId, tenantId: scope.tenantId } })) throw new AppError(404, '找不到商品');
    if (input.supplierId && !await tx.supplier.findFirst({ where: { id: input.supplierId, tenantId: scope.tenantId } })) {
      throw new AppError(404, '找不到供應商');
    }
    const line = await tx.purchaseLine.create({ data: { ...keys(scope), actorId: scope.actorId,
      productId: input.productId, stockLocationId: input.stockLocationId, orderedQuantity: input.orderedQuantity,
      supplierId: input.supplierId } });
    return { id: line.id, revision: line.revision };
  });
}

export function approveReceipt(input: z.infer<typeof schemas.receiptApproval>) {
  return operation('RECEIPT_APPROVAL', input.released ? ['update:products', 'release:product_batches'] : 'update:products', input, async ctx => {
    const { tx, scope } = ctx;
    const line = await tx.purchaseLine.findFirst({ where: { ...keys(scope), id: input.purchaseLineId } });
    if (!line) throw new AppError(404, '找不到採購行');
    await InventoryPostingService.lockProduct(tx, scope.tenantId, line.productId);
    await requireLocation(ctx, line.stockLocationId);
    const pack = await receiptPackage(ctx, line.productId, input.delivered, input.packageRevisionId, input.packageCount);
    if (input.released && new Date(input.expiryDate) < saleExpiryCutoff()) throw new AppError(409, '批號效期不允許放行');
    const current = await tx.purchaseLine.findFirstOrThrow({ where: { ...keys(scope), id: line.id } });
    if (current.revision !== input.lineRevision || input.delivered > current.orderedQuantity - current.deliveredQuantity) {
      throw new AppError(409, '採購行版本或待收數量已變更');
    }
    await checkReceiptSource(tx, scope, scope.actorId, current.productId, input);
    const { commandId: _command, ...data } = input;
    void _command;
    const row = await tx.receiptApproval.create({ data: { ...keys(scope), ...data, ...pack, stockLocationId: line.stockLocationId,
      expiryDate: new Date(input.expiryDate), approvedBy: scope.actorId } });
    return { id: row.id, purchaseLineId: line.id, lineRevision: current.revision };
  }, input.lineRevision, assertApprovalReceipt(input));
}

export function postDelivery(input: z.infer<typeof schemas.delivery>) {
  return operation('RECEIPT_DELIVERY', 'create:products', input, async ctx => {
    const { tx, scope } = ctx;
    const approval = await tx.receiptApproval.findFirst({ where: { id: input.approvalId, ...keys(scope) } });
    if (!approval) throw new AppError(404, '找不到驗收核准');
    const line = await tx.purchaseLine.findFirstOrThrow({ where: { id: approval.purchaseLineId, ...keys(scope) } });
    await InventoryPostingService.lockProduct(tx, scope.tenantId, line.productId);
    await requireLocation(ctx, line.stockLocationId);
    const pack = await receiptPackage(ctx, line.productId, approval.delivered, approval.packageRevisionId, approval.packageCount);
    if (pack && (pack.unitsPerPackage !== approval.unitsPerPackage || pack.stockUnitAtReceipt !== approval.stockUnitAtReceipt)) {
      throw new AppError(409, '已核准的包裝換算資料已變更', 'RECEIPT_PACKAGE_MISMATCH');
    }
    await checkReceiptSource(tx, scope, approval.approvedBy, line.productId, approval);
    const changed = await tx.purchaseLine.updateMany({ where: { ...keys(scope), id: line.id, stockLocationId: approval.stockLocationId,
      revision: approval.lineRevision, deliveredQuantity: { lte: line.orderedQuantity - approval.delivered } },
    data: { deliveredQuantity: { increment: approval.delivered }, revision: { increment: 1 } } });
    if (changed.count !== 1) throw new AppError(409, '核准版本已失效或累計實到量超過訂購量');
    const id = randomUUID();
    const movementId = await InventoryPostingService.receiveDelivery(tx, { ...scope, stockLocationId: line.stockLocationId,
      sourceType: 'RECEIPT_DELIVERY', sourceId: id, sourceRevision: approval.id, commandId: input.commandId,
      reason: approval.sourceRevision }, { productId: line.productId, batchNumber: approval.batchNumber,
      expiryDate: approval.expiryDate, cost: approval.unitCost.toString(), released: approval.released,
      quarantined: approval.quarantined, pending: approval.pending });
    await tx.receiptDelivery.create({ data: { id, ...keys(scope), purchaseLineId: line.id,
      stockLocationId: line.stockLocationId, approvalId: approval.id, movementId } });
    await appendReceiptPosted(tx, scope, id, input.commandId);
    return { id, purchaseLineId: line.id, approvalId: approval.id, movementId, revision: approval.lineRevision + 1 };
  }, 0, assertDeliveryReceipt(input));
}

export function postPhysicalReturn(input: z.infer<typeof schemas.physicalReturn>) {
  return operation('PHYSICAL_RETURN', ['create:products', 'read:orders'], input, async ctx => {
    const { tx, scope } = ctx;
    const allocation = await tx.saleBatchAllocation.findFirst({ where: { id: input.allocationId, ...keys(scope),
      movement: { storeId: scope.storeId, tenantId: scope.tenantId } } });
    if (!allocation) throw new AppError(404, '找不到此門店的銷售批次分配');
    await InventoryPostingService.lockProduct(tx, scope.tenantId, allocation.productId);
    await requireLocation(ctx, input.stockLocationId);
    const prior = await tx.physicalReturn.aggregate({ where: { ...keys(scope), allocationId: allocation.id }, _sum: { quantity: true } });
    if (input.quantity > allocation.quantity - (prior._sum.quantity ?? 0)) throw new AppError(409, '超過原銷售可退數量');
    if (input.observedBatchId !== null && input.observedBatchId !== allocation.batchId) throw new AppError(409, '實物批號與原分配不符');
    const id = randomUUID();
    const source = { ...scope, productId: allocation.productId, stockLocationId: input.stockLocationId, batchId: input.observedBatchId,
      sourceType: 'PHYSICAL_RETURN', sourceId: id, sourceRevision: allocation.id, commandId: input.commandId, reason: input.reason };
    const movementId = await InventoryPostingService.receiveReturn(tx, source, input.quantity);
    await tx.physicalReturn.create({ data: { id, ...keys(scope), allocationId: allocation.id,
      stockLocationId: input.stockLocationId, productId: allocation.productId, batchId: input.observedBatchId, quantity: input.quantity, movementId } });
    return { id, movementId };
  });
}

export function releaseReturn(input: z.infer<typeof schemas.returnRelease>) {
  if (!releasePolicyEnabled()) throw new AppError(403, '退回品再放行政策尚未啟用', 'RETURN_RELEASE_POLICY_REQUIRED');
  return operation('RETURN_RELEASE', ['release:product_batches', 'update:products'], input, async ctx => {
    const { tx, scope } = ctx;
    const row = await tx.physicalReturn.findFirst({ where: { id: input.returnId, ...keys(scope) } });
    if (!row) throw new AppError(404, '找不到隔離退回紀錄');
    await InventoryPostingService.lockProduct(tx, scope.tenantId, row.productId);
    await requireLocation(ctx, row.stockLocationId);
    const lot = row.batchId && await tx.productBatch.findFirst({ where: { id: row.batchId, ...keys(scope),
      productId: row.productId, status: 'RELEASED', expiryDate: { gte: saleExpiryCutoff() } } });
    if (!lot) throw new AppError(409, '未驗明、封鎖、隔離或已到期批號不可再放行');
    const disposed=await disposedQuantity(tx,scope,row.id);
    const changed = await tx.physicalReturn.updateMany({ where: { ...keys(scope), id: row.id,
      releasedQuantity: { lte: row.quantity - input.quantity - disposed } }, data: { releasedQuantity: { increment: input.quantity } } });
    if (changed.count !== 1) throw new AppError(409, '超過原退回可放行數量');
    const id = randomUUID();
    const movementId = await InventoryPostingService.transferDisposition(tx, { ...scope, productId: row.productId,
      stockLocationId: row.stockLocationId, batchId: lot.id, sourceType: 'RETURN_INSPECTION', sourceId: id,
      sourceRevision: row.id, commandId: input.commandId, reason: input.reason }, 'QUARANTINE', 'RELEASED', input.quantity);
    return { id, returnId: row.id, movementId };
  });
}

async function disposedQuantity(tx:CommandTransaction,scope:CommandScope,id:string){
 const aggregate=await tx.inventoryTransaction.aggregate({where:{...keys(scope),sourceType:'RETURN_DISPOSITION',sourceId:id},
   _sum:{quantity:true}});
 return -(aggregate._sum.quantity??0);
}
export function disposePhysicalReturn(input:z.infer<typeof schemas.returnDisposal>){
 return operation('RETURN_DISPOSITION',['read:orders','update:products'],input,async ctx=>{
  const {tx,scope}=ctx;
  const source=await tx.physicalReturn.findFirst({where:{...keys(scope),id:input.returnId}});
  if(!source)throw new AppError(404,'找不到退回來源');
  await InventoryPostingService.lockProduct(tx,scope.tenantId,source.productId);
  const row=await tx.physicalReturn.findFirstOrThrow({where:{...keys(scope),id:input.returnId}});
  await requireLocation(ctx,row.stockLocationId);
  const removed=await disposedQuantity(tx,scope,row.id);
  if(row.quantity-row.releasedQuantity-removed<input.quantity)throw new AppError(409,'超過此原單仍在隔離的數量');
  if(input.supplierId&&!await tx.supplier.findFirst({where:{tenantId:scope.tenantId,id:input.supplierId}}))throw new AppError(422,'供應商不屬本店');
  const movementId=await InventoryPostingService.disposeReturnedStock(tx,{...scope,stockLocationId:row.stockLocationId,productId:row.productId,batchId:row.batchId,
   sourceType:'RETURN_DISPOSITION',sourceId:row.id,sourceRevision:input.commandId,commandId:input.commandId,reason:input.reason},input.quantity);
  return {id:movementId,returnId:row.id,movementId,quantity:input.quantity,outcome:input.outcome,supplierId:input.supplierId??null,evidenceRef:input.evidenceRef,remaining:row.quantity-row.releasedQuantity-removed-input.quantity};
 });
}
