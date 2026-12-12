import { prisma } from '../../lib/prisma';
import { tenantPersistence } from '../../lib/tenant-persistence';
import { AppError } from '../../lib/errors';
import { systemClock, taipeiBusinessDay, type Clock } from '../../lib/business-day';

export async function getTodayPosOrders(shiftId?: string, clock: Clock = systemClock) {
  const tenant = tenantPersistence();
  const { start, end } = taipeiBusinessDay(clock());
  return prisma.order.findMany({
    where: tenant.where({
      createdAt: { gte: start, lt: end },
      ...(shiftId ? { shiftId } : {}),
    }),
    include: {
      items: {
        include: { product: { select: { tenantId: true, id: true, name: true, sku: true } } },
      },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 200,
  });
}

export async function getPosOrderById(orderId: string) {
  const tenant = tenantPersistence();
  const order = await prisma.order.findFirst({
    where: tenant.where({ id: orderId }),
    include: {
      items: {
        include: {
          product: { select: { tenantId: true, id: true, name: true, sku: true } },
          batchAllocations: {
            where: tenant.where(),
            include: { batch: { select: { tenantId: true, storeId: true, productId: true, id: true, batchNumber: true, expiryDate: true } } },
          },
        },
      },
    },
  });
  if (!order) throw new AppError(404, 'Order not found');
  return order;
}
