import { randomUUID } from 'node:crypto';
import { Prisma, type BatchStockStatus } from '@prisma/client';
import { z } from 'zod';
import { AppError } from './errors';
import { reservationIneligible } from './stock-posting-error';
import { markLedgerWriter } from '../platform/access/ledger-cutover';
import { applyPostingScope, postingScope } from './stock-scope';
import { deductSaleStock } from './sale-stock';
import { eligibleSaleBatch, saleExpiryCutoff } from './batch-expiry';
import { activeLocationIds } from './eligible-stock';
import { systemClock, taipeiBusinessDay, type Clock } from './business-day';
import {
  changeBalance, changeReservation, checkLotProjection, incrementPhysical, lockProduct, writeMovement,
  type MovementSource, type StockKey, type StockTransaction,
} from './stock-ledger';

interface SaleLine { productId: string; quantity: number }
export interface DebitedLine extends SaleLine {
  id: string;
  allocations: { batchId: string; quantity: number; expiryDateAtSale: Date }[];
  entries: { batchId: string; stockLocationId: string | null; disposition: 'RELEASED'; delta: number }[];
}

type Receipt = {
  productId: string; batchNumber: string; expiryDate: Date; cost: string;
  released: number; quarantined: number; pending: number;
};
type Source = Omit<MovementSource, 'productId' | 'batchId'>;

/** All inventory quantities change in the caller-owned transaction. The product
 * lock serializes lot identity, physical projection and scoped balance changes.
 */
export class InventoryPostingService {
  static async receiveBatch(tx: StockTransaction,
    data: { productId: string; batchNumber: string; expiryDate: string; quantity: number; costPrice: number; status?: BatchStockStatus },
    actorId?: string, reason?: string, reauthorize?: () => Promise<void>) {
    if (!Number.isSafeInteger(data.quantity) || data.quantity <= 0 || data.quantity > 2_147_483_647) {
      throw new AppError(400, '進貨數量必須為有效正整數');
    }
    if (!z.string().datetime().safeParse(data.expiryDate).success) throw new AppError(400, '請提供完整且有效的批次效期');
    if (!Number.isFinite(data.costPrice) || data.costPrice <= 0 || data.costPrice >= 100_000_000
        || new Prisma.Decimal(data.costPrice).decimalPlaces() > 4) throw new AppError(400, '進貨成本須大於零、小於一億且最多四位小數');
    const scope = await applyPostingScope(tx);
    await markLedgerWriter(tx);
    if (!await tx.product.findFirst({ where: { id: data.productId, tenantId: scope.tenantId } })) throw new AppError(404, 'Product not found');
    const lotId = randomUUID();
    const status = data.status ?? 'QUARANTINE';
    const expiryDate = new Date(data.expiryDate);
    await incrementPhysical(tx, scope.tenantId, data.productId, data.quantity);
    if (reauthorize) await reauthorize();
    if (status === 'RELEASED' && expiryDate < saleExpiryCutoff()) throw new AppError(400, '到期當日或過期批次不可驗收為可售');
    const batch = await tx.productBatch.create({
      data: { tenantId: scope.tenantId, storeId: scope.storeId, id: lotId, productId: data.productId, batchNumber: data.batchNumber,
        quantity: data.quantity, costPrice: data.costPrice, expiryDate, status },
      include: { product: { select: { id: true, name: true, sku: true } } },
    });
    await this.receiptEntries(tx, { ...scope, actorId: actorId ?? scope.actorId, stockLocationId: null,
      productId: data.productId, batchId: batch.id, sourceType: 'INITIAL_RECEIPT', sourceId: batch.id,
      sourceRevision: '1', commandId: null, reason: reason ?? `批次進貨 ${batch.batchNumber}` },
    [{ disposition: status, quantity: data.quantity }], batch.costPrice.toString());
    return batch;
  }

  private static async receiptEntries(tx: StockTransaction, source: MovementSource & { batchId: string },
    portions: { disposition: BatchStockStatus; quantity: number }[], cost: string) {
    const entries = portions.filter(p => p.quantity > 0).map(p => ({
      batchId: source.batchId, stockLocationId: source.stockLocationId, disposition: p.disposition, delta: p.quantity,
    }));
    for (const entry of entries) {
      await changeBalance(tx, { tenantId: source.tenantId, storeId: source.storeId, productId: source.productId,
        batchId: source.batchId, stockLocationId: source.stockLocationId, disposition: entry.disposition }, entry.delta);
    }
    const quantity = entries.reduce((sum, entry) => sum + entry.delta, 0);
    const movementId = await writeMovement(tx, source, 'IN', quantity, entries, cost);
    await tx.receiptCostLayer.create({ data: { tenantId: source.tenantId, storeId: source.storeId, stockLocationId: source.stockLocationId,
      productId: source.productId, batchId: source.batchId, movementId, quantity, unitCost: cost } });
    return movementId;
  }

  static async receiveDelivery(tx: StockTransaction, source: Source, receipt: Receipt) {
    await markLedgerWriter(tx);
    const { tenantId, stockLocationId } = source;
    if (!stockLocationId) throw new AppError(400, '正式收貨需要庫位');
    const quantity = receipt.released + receipt.quarantined + receipt.pending;
    if (quantity === 0) return null; // Entire delivery rejected, no inventory or cost posting.
    await incrementPhysical(tx, tenantId, receipt.productId, quantity);
    if (receipt.released && receipt.expiryDate < saleExpiryCutoff()) throw new AppError(409, '效期不允許收為可售');
    const where = { tenantId, storeId: source.storeId, productId: receipt.productId, batchNumber: receipt.batchNumber };
    const existing = await tx.productBatch.findFirst({ where });
    // Printed lot expiry is a Taipei calendar date; keep both original observations in their records.
    if (existing && (taipeiBusinessDay(existing.expiryDate).date !== taipeiBusinessDay(receipt.expiryDate).date
        || (receipt.released > 0 && existing.status !== 'RELEASED'))) throw new AppError(409, '既有批號效期或整批狀態不符');
    if (existing) await checkLotProjection(tx, source, receipt.productId, existing.id, existing.quantity);
    const batch = existing ?? await tx.productBatch.create({ data: { ...where, expiryDate: receipt.expiryDate,
      quantity: 0, costPrice: receipt.cost, status: receipt.released > 0 ? 'RELEASED' : 'QUARANTINE' } });
    await tx.productBatch.updateMany({ where: { ...where, id: batch.id }, data: { quantity: { increment: quantity } } });
    return this.receiptEntries(tx, { ...source, productId: receipt.productId, batchId: batch.id }, [
      { disposition: 'RELEASED', quantity: receipt.released },
      { disposition: 'QUARANTINE', quantity: receipt.quarantined + receipt.pending },
    ], receipt.cost);
  }

  static async debitSale(tx: StockTransaction, items: readonly SaleLine[], clock: Clock = systemClock,
    held?: { batchId: string; balanceId: string }) {
    if (held && items.length !== 1) throw new AppError(400, '一次只可交付一筆保留明細');
    const { tenantId, storeId } = await applyPostingScope(tx);
    await markLedgerWriter(tx);
    const products = await deductSaleStock(tx, items);
    const lines: DebitedLine[] = [];
    for (const item of items) {
      const product = products.get(item.productId)!;
      const batches = await tx.productBatch.findMany({ where: { tenantId, storeId, productId: item.productId, ...eligibleSaleBatch(clock()),
        ...(held && { id: held.batchId }) },
        orderBy: [{ expiryDate: 'asc' }, { receivedAt: 'asc' }, { id: 'asc' }] });
      const line: DebitedLine = { ...item, id: randomUUID(), allocations: [], entries: [] };
      let remaining = item.quantity;
      for (const batch of batches) {
        if (!remaining) break;
        await checkLotProjection(tx, { tenantId, storeId }, item.productId, batch.id, batch.quantity);
        const key = { tenantId, storeId, productId: item.productId, batchId: batch.id, disposition: 'RELEASED' as const };
        const balances = await tx.stockBalance.findMany({ where: { ...key, quantity: { gt: 0 }, ...(held && { id: held.balanceId }) },
          orderBy: [{ stockLocationId: 'asc' }, { id: 'asc' }] });
        // Legacy unassigned stock keeps the v1 rule. Never issue from a retired bin.
        const binIds = balances.flatMap(b => b.stockLocationId ? [b.stockLocationId] : []);
        const openBins = await activeLocationIds(tx, key, binIds);
        let allocated = 0;
        for (const balance of balances) {
          if (balance.stockLocationId !== null && !openBins.has(balance.stockLocationId)) continue;
          const take = Math.min(remaining, balance.quantity - balance.reserved);
          if (take <= 0) continue;
          await changeBalance(tx, { ...key, stockLocationId: balance.stockLocationId }, -take);
          line.entries.push({ stockLocationId: balance.stockLocationId, batchId: batch.id, disposition: 'RELEASED', delta: -take });
          remaining -= take;
          allocated += take;
          if (!remaining) break;
        }
        if (!allocated) continue;
        const changed = await tx.productBatch.updateMany({ where: { id: batch.id, tenantId, storeId, productId: item.productId,
          quantity: { gte: allocated }, status: 'RELEASED', expiryDate: { equals: batch.expiryDate, gte: saleExpiryCutoff(clock()) } },
        data: { quantity: { decrement: allocated } } });
        if (changed.count !== 1) {
          if (held) throw reservationIneligible();
          throw new AppError(400, `商品「${product.name}」批次庫存或效期狀態已變更，請重新確認`);
        }
        line.allocations.push({ batchId: batch.id, quantity: allocated, expiryDateAtSale: batch.expiryDate });
      }
      if (remaining > 0) {
        if (held) throw reservationIneligible();
        throw new AppError(400, `商品「${product.name}」無足夠可出庫批次（到期當日、過期、隔離或封鎖批次不可出庫）`);
      }
      lines.push(line);
    }
    return { products, lines };
  }

  static async recordSale(tx: StockTransaction, orderId: string, lines: readonly DebitedLine[], notes: string, commandId?: string) {
    const scope = postingScope();
    for (const line of lines) {
      const movementId = await writeMovement(tx, { ...scope, stockLocationId: null, productId: line.productId, batchId: null,
        sourceType: 'SALE', sourceId: line.id, sourceRevision: '1', commandId: commandId ?? null, reason: notes },
      'OUT', line.quantity, line.entries, undefined, orderId);
      await tx.saleBatchAllocation.createMany({ data: line.allocations.map(allocation => ({
        tenantId: scope.tenantId, storeId: scope.storeId, orderId, orderItemId: line.id, productId: line.productId, movementId, ...allocation,
      })) });
    }
  }

  private static async changeReturnedBatch(tx:StockTransaction,source:MovementSource,delta:number){
    if(!source.batchId)return;
    const key={id:source.batchId,tenantId:source.tenantId,storeId:source.storeId,productId:source.productId};
    const batch=await tx.productBatch.findFirst({where:key});
    if(!batch)throw new AppError(409,'退回批號不符');
    await checkLotProjection(tx,source,source.productId,source.batchId,batch.quantity);
    const result=await tx.productBatch.updateMany({where:{...key,quantity:{gte:Math.max(0,-delta),lte:2147483647-Math.max(0,delta)}},data:{quantity:{increment:delta}}});
    if(result.count!==1)throw new AppError(409,'批號數量不足或超出上限');
  }

  static async receiveReturn(tx: StockTransaction, source: MovementSource, quantity: number) {
    await markLedgerWriter(tx);
    await incrementPhysical(tx, source.tenantId, source.productId, quantity);
    await this.changeReturnedBatch(tx,source,quantity);
    const entry = { batchId: source.batchId, stockLocationId: source.stockLocationId, disposition: 'QUARANTINE' as const, delta: quantity };
    await changeBalance(tx, { tenantId: source.tenantId, storeId: source.storeId, productId: source.productId,
      stockLocationId: source.stockLocationId, batchId: source.batchId, disposition: entry.disposition }, quantity);
    return writeMovement(tx, source, 'PHYSICAL_RETURN', quantity, [entry]);
  }

  // Only a documented physical removal from QUARANTINE; never moves stock into RELEASED.
  static async disposeReturnedStock(tx:StockTransaction,source:MovementSource,quantity:number){
    await markLedgerWriter(tx);
    if(!Number.isSafeInteger(quantity)||quantity<=0)throw new AppError(422,'數量無效');
    await incrementPhysical(tx,source.tenantId,source.productId,-quantity);
    await this.changeReturnedBatch(tx,source,-quantity);
    const entry={batchId:source.batchId,stockLocationId:source.stockLocationId,disposition:'QUARANTINE' as const,delta:-quantity};
    await changeBalance(tx,{batchId:source.batchId,stockLocationId:source.stockLocationId,disposition:'QUARANTINE',tenantId:source.tenantId,storeId:source.storeId,productId:source.productId},-quantity);
    return writeMovement(tx,source,'RETURN_DISPOSITION',-quantity,[entry]);
  }

  /** Same store and released lot, one pair of opposite entries. No receipt,
   * sale, reclassification or modification of either physical projection. */
  static async moveReleasedStock(tx: StockTransaction, scope: { tenantId: string; storeId: string; actorId: string },
    move: { commandId: string; productId: string; batchId: string; fromLocationId: string;
      toLocationId: string; quantity: number; reason: string }, payloadHash: string,
    afterLock: () => Promise<void>, beforeCommit: (check: () => void) => void) {
    const { tenantId, storeId, actorId } = scope;
    const { commandId, productId, batchId, fromLocationId, toLocationId, quantity, reason } = move;
    if (!fromLocationId || !toLocationId || fromLocationId === toLocationId ||
        !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 2_147_483_647 || !reason.trim()) {
      throw new AppError(400, '移位庫位、數量或原因無效');
    }
    await markLedgerWriter(tx);
    await lockProduct(tx, tenantId, productId);
    // A revoked membership after a wait must not look like a missing bin.
    await afterLock();
    const locations = await activeLocationIds(tx, scope, [fromLocationId, toLocationId]);
    if (locations.size !== 2) throw new AppError(404, '找不到此門店的有效庫位');
    const [lot] = await tx.$queryRaw<{ quantity: number; expiryDate: Date }[]>`
      SELECT quantity, expiry_date AS "expiryDate" FROM product_batches
      WHERE tenant_id=${tenantId} AND store_id=${storeId} AND product_id=${productId}
        AND id=${batchId} AND status='RELEASED' AND isfinite(expiry_date) FOR SHARE`;
    if (!lot || lot.quantity < quantity) throw new AppError(409, '批次未放行或可移數量不足');
    const checkExpiry = () => {
      if (lot.expiryDate < saleExpiryCutoff()) throw new AppError(409, '到期當日或過期批次不可移入可售庫位');
    };
    checkExpiry();
    await checkLotProjection(tx, scope, productId, batchId, lot.quantity);
    const key = { tenantId, storeId, productId, batchId, disposition: 'RELEASED' as const };
    // changeBalance keeps the source's entire reservation in place. The
    // location triggers lock both bins, including a newly created balance.
    await changeBalance(tx, { ...key, stockLocationId: fromLocationId }, -quantity);
    await changeBalance(tx, { ...key, stockLocationId: toLocationId }, quantity);
    const movementId = await writeMovement(tx, {
      tenantId, storeId, actorId, productId, batchId, commandId, stockLocationId: fromLocationId,
      sourceType: 'STOCK_MOVE', sourceId: commandId, sourceRevision: payloadHash, reason,
    }, 'LOCATION_TRANSFER', quantity, [
      { batchId, stockLocationId: fromLocationId, disposition: 'RELEASED', delta: -quantity },
      { batchId, stockLocationId: toLocationId, disposition: 'RELEASED', delta: quantity },
    ], undefined, toLocationId);
    await checkLotProjection(tx, scope, productId, batchId, lot.quantity);
    // A wait on either bin or the final authorization can cross midnight.
    checkExpiry();
    beforeCommit(checkExpiry);
    return movementId;
  }

  static async transferDisposition(tx: StockTransaction, source: MovementSource,
    from: BatchStockStatus, to: BatchStockStatus, quantity: number) {
    await markLedgerWriter(tx);
    const key = { tenantId: source.tenantId, storeId: source.storeId, stockLocationId: source.stockLocationId,
      productId: source.productId, batchId: source.batchId };
    const entries = [{ disposition: from, delta: -quantity }, { disposition: to, delta: quantity }];
    for (const entry of entries) await changeBalance(tx, { ...key, disposition: entry.disposition }, entry.delta);
    return writeMovement(tx, source, 'DISPOSITION_TRANSFER', quantity, entries.map(entry => ({ ...entry,
      stockLocationId: key.stockLocationId, batchId: key.batchId })));
  }

  static async changeLegacyLotDisposition(tx: StockTransaction, source: MovementSource, from: BatchStockStatus, to: BatchStockStatus) {
    const key: StockKey = { tenantId: source.tenantId, storeId: source.storeId, productId: source.productId, batchId: source.batchId,
      stockLocationId: null, disposition: from };
    const balance = await tx.stockBalance.findFirst({ where: key });
    if (!balance?.quantity) return;
    // The caller has already updated the lot in this transaction. The cutover
    // locks product_batches against concurrent writers before publishing generation 2.
    const [cutover] = await tx.$queryRaw<{ active: boolean }[]>`
      SELECT EXISTS (SELECT FROM inventory_writer_cutover WHERE generation = 2) AS active`;
    if (cutover.active) {
      await this.transferDisposition(tx, source, from, to, balance.quantity);
    } else {
      // V1 records the authorized status change in product_batch_changes. Keep
      // its observed balance sellable/held accordingly without posting an event.
      await changeBalance(tx, key, -balance.quantity);
      await changeBalance(tx, { ...key, disposition: to }, balance.quantity);
    }
  }

  static changeReservation = changeReservation;
  static lockProduct = lockProduct;
}
