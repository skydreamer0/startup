import { prisma } from '../../lib/prisma';
import { tenantPersistence } from '../../lib/tenant-persistence';

export async function getActivePosShift() {
  const tenant = tenantPersistence();
  return prisma.shift.findFirst({
    where: tenant.where({ status: 'OPEN' }),
    include: { staff: { select: { id: true, fullName: true } } },
    orderBy: { openedAt: 'desc' },
  });
}
