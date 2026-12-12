import { randomUUID } from 'node:crypto';
import type { BatchStockStatus, Prisma, Product, ProductBatch, StockBalance } from '@prisma/client';
import { AppError } from './errors';
import { rethrowStockPostingError } from './stock-posting-error';

// Concrete operations used by posting. Both the v1 tenant extension and the
// scoped command transaction implement these methods on the same live connection.
export interface StockTransaction {
  $queryRaw: Prisma.TransactionClient['$queryRaw'];
  product: {
    findFirst(args: { where: Prisma.ProductWhereInput }): Promise<Product | null>;
    updateMany(args: Prisma.ProductUpdateManyArgs): Promise<Prisma.BatchPayload>;
  };
  productBatch: {
    create(args: Prisma.ProductBatchCreateArgs): Promise<ProductBatch>;
    findFirst(args: { where: Prisma.ProductBatchWhereInput }): Promise<ProductBatch | null>;
    findMany(args: { where: Prisma.ProductBatchWhereInput; orderBy: Prisma.ProductBatchOrderByWithRelationInput[] }): Promise<ProductBatch[]>;
    updateMany(args: Prisma.ProductBatchUpdateManyArgs): Promise<Prisma.BatchPayload>;
  };
  stockBalance: {
    aggregate(args: { where: Prisma.StockBalanceWhereInput; _sum: { quantity: true } }): Promise<{ _sum: { quantity: number | null } }>;
    findFirst(args: { where: Prisma.StockBalanceWhereInput }): Promise<StockBalance | null>;
    findMany(args: { where: Prisma.StockBalanceWhereInput; orderBy: Prisma.StockBalanceOrderByWithRelationInput[] }): Promise<StockBalance[]>;
    create(args: Prisma.StockBalanceCreateArgs): Promise<unknown>;
    updateMany(args: Prisma.StockBalanceUpdateManyArgs): Promise<Prisma.BatchPayload>;
  };
  stockEntry: { createMany(args: Prisma.StockEntryCreateManyArgs): Promise<unknown> };
  inventoryTransaction: { create(args: Prisma.InventoryTransactionCreateArgs): Promise<unknown> };
  saleBatchAllocation: { createMany(args: Prisma.SaleBatchAllocationCreateManyArgs): Promise<unknown> };
  receiptCostLayer: { create(args: Prisma.ReceiptCostLayerCreateArgs): Promise<unknown> };
}
export type StockScope = { tenantId: string; storeId: string };
export type StockKey = StockScope & {
  productId: string; stockLocationId: string | null; batchId: string | null; disposition: BatchStockStatus;
};
export type MovementSource = StockScope & {
  productId: string; stockLocationId: string | null; batchId: string | null;
  sourceType: string; sourceId: string; sourceRevision: string; commandId: string | null; actorId: string | null; reason: string;
};

/** Internal persistence used only by InventoryPostingService, after the product row is locked. */
export async function lockProduct(tx: StockTransaction, tenantId: string, productId: string) {
  const locked = await tx.$queryRaw<{id: string}[]>`
    SELECT id FROM products WHERE id = ${productId} AND tenant_id = ${tenantId} FOR UPDATE`;
  if (!locked.length) throw new AppError(404, '找不到商品');
}

export async function changeBalance(tx: StockTransaction, key: StockKey, delta: number) {
  if (!Number.isSafeInteger(delta) || delta === 0) throw new AppError(400, '異動數量無效');
  const row = await tx.stockBalance.findFirst({ where: key });
  if (!row) {
    if (delta < 0) throw new AppError(409, '庫位可用餘額不足');
    await tx.stockBalance.create({ data: { ...key, quantity: delta, reserved: 0 } });
    return;
  }
  const next = row.quantity + delta;
  if (next < row.reserved || next > 2_147_483_647) throw new AppError(409, '庫位可用餘額不足或超出上限');
  const changed = await tx.stockBalance.updateMany({
    where: { ...key, id: row.id, quantity: row.quantity, reserved: row.reserved }, data: { quantity: next },
  });
  if (changed.count !== 1) throw new AppError(409, '庫位餘額已變更');
}

export async function writeMovement(tx: StockTransaction, source: MovementSource, type: string, quantity: number,
  entries: { stockLocationId: string | null; batchId: string | null; disposition: BatchStockStatus; delta: number }[],
  cost?: string, referenceId = source.sourceId) {
  const id = randomUUID();
  await tx.inventoryTransaction.create({ data: {
    ...source, id, type, quantity, referenceId, notes: source.reason, costPriceAtReceipt: cost,
  } });
  try {
    await tx.stockEntry.createMany({ data: entries.map(entry => ({
      tenantId: source.tenantId, storeId: source.storeId, productId: source.productId, movementId: id, ...entry,
    })) });
  } catch (error) { rethrowStockPostingError(error); }
  return id;
}

export async function incrementPhysical(tx: StockTransaction, tenantId: string, productId: string, quantity: number) {
  if (!Number.isSafeInteger(quantity) || Math.abs(quantity)>2_147_483_647) throw new AppError(422,'實物數量超出範圍');
  const result = await tx.product.updateMany({
    where: { id: productId, tenantId, stockQuantity: { gte: Math.max(0,-quantity), lte: 2_147_483_647 - Math.max(0,quantity) } },
    data: { stockQuantity: { increment: quantity } },
  });
  if (result.count !== 1) throw new AppError(400, '商品庫存帳量異常或超出數量上限，請先核對');
}

export async function checkLotProjection(tx: StockTransaction, scope: StockScope, productId: string, batchId: string, physical: number) {
  const sum = await tx.stockBalance.aggregate({ where: { tenantId: scope.tenantId, storeId: scope.storeId, productId, batchId }, _sum: { quantity: true } });
  if ((sum._sum.quantity ?? 0) !== physical) throw new AppError(409, '批次與庫位實物量不符，請先核對', 'STOCK_PROJECTION_MISMATCH');
}

/** Change occupancy only. Never write a physical movement for an unshipped hold. */
export async function changeReservation(tx: StockTransaction, balance: StockBalance, delta: number) {
  const reserved = balance.reserved + delta;
  if (!Number.isSafeInteger(delta) || reserved < 0 || reserved > balance.quantity) {
    throw new AppError(409, '指定庫位可保留數量不足', 'INSUFFICIENT_UNRESERVED_STOCK');
  }
  const { tenantId, storeId, id, productId, batchId, stockLocationId, quantity } = balance;
  const result = await tx.stockBalance.updateMany({ where: { tenantId, storeId, id, productId, batchId,
    stockLocationId, disposition: 'RELEASED', quantity, reserved: balance.reserved }, data: { reserved } });
  if (result.count !== 1) throw new AppError(409, '庫位餘額已變更', 'RESERVATION_BALANCE_CHANGED');
}
