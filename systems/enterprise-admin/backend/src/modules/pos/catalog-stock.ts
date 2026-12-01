import type { Prisma } from '@prisma/client';
import { eligibleSaleBatch } from '../../lib/batch-expiry';
import { AppError } from '../../lib/errors';
import { prisma } from '../../lib/prisma';
import { tenantPersistence } from '../../lib/tenant-persistence';

/** Same-snapshot stock display for catalogue and exact-SKU reads. */
export async function findPosProducts(args: Pick<Prisma.ProductFindManyArgs, 'where' | 'orderBy' | 'take'>) {
  const tenant = tenantPersistence();
  return prisma.$transaction(async tx => {
    const products = await tx.product.findMany({
      ...args, where: tenant.where(args.where ?? {}),
      include: { category: { select: { id: true, name: true } } },
    });
    if (products.length === 0) return [];
    const batches = await tx.productBatch.groupBy({
      by: ['productId'],
      where: tenant.where({ productId: { in: products.map(p => p.id) },
        ...eligibleSaleBatch() }),
      _sum: { quantity: true },
    });
    const eligible = new Map(batches.map(batch => {
      const units = batch._sum.quantity ?? 0;
      if (!Number.isSafeInteger(units)) throw new AppError(422, '批次合計超出可顯示的數量範圍');
      return [batch.productId, units];
    }));
    return products.map(product => ({ ...product, eligibleReleasedQuantity: eligible.get(product.id) ?? 0 }));
  }, { isolationLevel: 'RepeatableRead' });
}
