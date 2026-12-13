import { prisma } from '../../lib/prisma';
import { tenantPersistence } from '../../lib/tenant-persistence';

export async function listPosStaff() {
  const tenant = tenantPersistence();
  return prisma.user.findMany({
    where: tenant.where({ status: 'active', deletedAt: null }),
    select: { id: true, fullName: true },
    orderBy: { fullName: 'asc' },
  });
}
