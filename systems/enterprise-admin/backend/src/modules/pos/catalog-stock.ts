import type { Prisma } from '@prisma/client';
import { eligibleStockByProduct } from '../../lib/eligible-stock';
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
    const eligible = await eligibleStockByProduct(tx, products.map(product => product.id));
    return products.map(product => ({ ...product, eligibleReleasedQuantity: eligible.get(product.id) ?? 0 }));
  }, { isolationLevel: 'RepeatableRead' });
}
