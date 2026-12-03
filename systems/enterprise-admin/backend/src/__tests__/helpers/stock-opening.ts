import type { PrismaClient } from '@prisma/client';

/** Mirror explicit opening observations of directly seeded synthetic batches.
 * Only used before the first posting in the fixture's own product. */
export async function seedOpeningBalances(db: PrismaClient, tenantId: string, productId: string) {
  const lots = await db.productBatch.findMany({ where: { tenantId, productId } });
  await db.stockBalance.deleteMany({ where: { tenantId, productId } });
  await db.stockBalance.createMany({ data: lots.map(lot => ({ tenantId, storeId: tenantId,
    productId, batchId: lot.id, disposition: lot.status, quantity: lot.quantity, reserved: 0 })) });
}
