import type { prisma } from './prisma';
import { eligibleSaleBatch } from './batch-expiry';
import { AppError } from './errors';
import { tenantPersistence } from './tenant-persistence';

/** Read inside the same snapshot as the product or package being displayed. */
export async function eligibleStockByProduct(tx: Pick<typeof prisma, 'productBatch'>, productIds: string[], at = new Date()) {
  if (productIds.length === 0) return new Map<string, number>();
  const tenant = tenantPersistence();
  const batches = await tx.productBatch.groupBy({
    by: ['productId'],
    where: tenant.where({ productId: { in: productIds }, ...eligibleSaleBatch(at) }),
    _sum: { quantity: true },
  });
  return new Map(batches.map(batch => {
    const units = batch._sum.quantity ?? 0;
    if (!Number.isSafeInteger(units)) throw new AppError(422, '批次合計超出可顯示的數量範圍');
    return [batch.productId, units];
  }));
}
