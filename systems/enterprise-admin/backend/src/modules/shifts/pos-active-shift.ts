import {activePolicy,hasEnrolledBefore} from '../store-policy/public';
import {withScopedTransaction} from '../../platform/access/scoped-db';
import type {RequestScope} from '../../platform/access/request-context';
import {testFinanceEnabled} from '../../lib/test-finance-policy';
import { prisma } from '../../lib/prisma';
import { tenantPersistence } from '../../lib/tenant-persistence';

export async function getActivePosShift(scope:RequestScope) {
  if(!testFinanceEnabled())return withScopedTransaction(scope,async tx=>{
    const enrolled=await activePolicy(tx,scope);
    if(!enrolled && await hasEnrolledBefore(tx,scope))return null;
    return tx.shift.findFirst({where:{tenantId:scope.tenantId,storeId:scope.storeId,status:'OPEN',...(enrolled?{staffId:scope.actorId}:{})},
      include:{staff:{select:{id:true,fullName:true}}},orderBy:{openedAt:'desc'}});
  });
  const tenant = tenantPersistence();
  return prisma.shift.findFirst({
    where: tenant.where({ status: 'OPEN' }),
    include: { staff: { select: { id: true, fullName: true } } },
    orderBy: { openedAt: 'desc' },
  });
}
