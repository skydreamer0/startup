import type { Prisma } from '@prisma/client';
import { eligibleStockByProduct } from '../../lib/eligible-stock';
import { prisma } from '../../lib/prisma';
import { tenantPersistence } from '../../lib/tenant-persistence';

/** Same-snapshot stock display for catalogue and exact-SKU reads. */
async function findPosProducts(args: Pick<Prisma.ProductFindManyArgs, 'where' | 'orderBy' | 'take'>) {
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

export function findPosProductBySku(code: string) {
  return findPosProducts({ where: { sku: code }, orderBy: { id: 'asc' } });
}

export async function getPosCategories() {
  const tenant = tenantPersistence();
  return prisma.productCategory.findMany({
    where: tenant.where(),
    select: { id: true, name: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
}

export async function listPosProducts(filters: { q?: string; categoryId?: string; inStockOnly?: string }) {
  const where: Prisma.ProductWhereInput = {
    ...(filters.q
      ? {
          OR: [
            { name: { contains: filters.q, mode: 'insensitive' } },
            { sku: { contains: filters.q, mode: 'insensitive' } },
          ],
        }
      : {}),
    ...(filters.categoryId ? { categoryId: filters.categoryId } : {}),
    ...(filters.inStockOnly === 'true' ? { stockQuantity: { gt: 0 } } : {}),
  };

  return findPosProducts({
    where, orderBy: [{ name: 'asc' }, { id: 'asc' }],
    take: 100,
  });
}
