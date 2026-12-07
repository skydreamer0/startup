import { Prisma } from '@prisma/client';
import { activePolicy,guardPostingDay,hasEnrolledBefore,policyOffice } from '../store-policy/public';
import { type RequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { taipeiBusinessDay } from '../../lib/business-day';
import { verifyDrawerCount } from '../../lib/shift-cash-reconciliation';
import { testFinanceEnabled } from '../../lib/test-finance-policy';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../lib/errors';
import { requireTenantId } from '../../lib/tenant.context';
import { aggregateOrderPayments } from '../../lib/order-payment-totals';

import { netTenders, paidShiftOrders, rejectLegacyRefunds, shiftRefundTotals } from '../../lib/shift-refund-totals';

export interface CreateShiftDto {
  staffId: string;
  openingCash?: number;
  notes?: string;
}

export interface CloseShiftDto {
  closingCash: number;
  notes?: string;
}

export class ShiftService {
  static async getAll(filters?: { status?: string }) {
    const tenantId = requireTenantId();
    return prisma.shift.findMany({
      where: {
        tenantId,
        ...(filters?.status ? { status: filters.status } : {}),
      },
      include: {
        staff: { select: { id: true, fullName: true, email: true } },
        _count: { select: { orders: true, settlements: true } },
      },
      orderBy: { openedAt: 'desc' },
    });
  }

  static async getById(id: string) {
    const tenantId = requireTenantId();
    const shift = await prisma.shift.findFirst({
      where: { id, tenantId },
      include: {
        staff: { select: { id: true, fullName: true, email: true } },
        orders: {
          select: { id: true, totalAmount: true, paymentMethod: true, status: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
          take: 20,
        },
        settlements: true,
      },
    });
    if (!shift) throw new AppError(404, 'Shift not found');
    return shift;
  }

  static async create(data: CreateShiftDto, scope:RequestScope) {
    const tenantId = requireTenantId();
    const open=async(tx:Prisma.TransactionClient) => {
      let lockedDay: string | undefined;
      if(scope&&!testFinanceEnabled()){
        const policy=await activePolicy(tx,scope);
        if(!policy&&await hasEnrolledBefore(tx,scope))throw new AppError(403,'門市政策已停用');
        if(policy){
          lockedDay=taipeiBusinessDay().date;
          await guardPostingDay(tx,scope,lockedDay);
          if(taipeiBusinessDay().date!==lockedDay)throw new AppError(409,'營業日已切換，請重新開班','SHIFT_CROSSED_MIDNIGHT');
          if(data.staffId!==scope.actorId){
            // Other employees' membership rows remain invisible to the application. A personal
            // password appointment and live shift-management permission authorize one exact check.
            if(!await policyOffice(tx,scope))throw new AppError(403,'僅獲委任主管可替他人開班');
            const [member]=await tx.$queryRaw<{allowed:boolean}[]>`SELECT pharmacy_may_open_colleague_shift(${data.staffId}::text) AS allowed`;
            const eligible=member?.allowed && await tx.userRole.findFirst({where:{tenantId,userId:data.staffId,role:{tenantId,deletedAt:null,
              rolePermissions:{some:{permission:{action:'manage',resource:'pos'}}}}},select:{roleId:true}});
            if(!eligible)throw new AppError(404,'此門市沒有可排班的收銀員');
          }else{
            const member=await tx.storeMembership.findFirst({where:{tenantId,storeId:scope.storeId,userId:data.staffId,revokedAt:null},select:{id:true}});
            if(!member)throw new AppError(404,'此門市沒有這名在職員工');
          }
        }
      }
      // Serialize open requests for this employee even before the first shift exists.
      const staff = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM users WHERE tenant_id = ${tenantId} AND id = ${data.staffId}
          AND deleted_at IS NULL AND status = 'active' FOR UPDATE`;
      if (staff.length === 0) throw new AppError(404, 'Active staff member not found');

      const openShift = await tx.shift.findFirst({ where: { tenantId, staffId: data.staffId, status: 'OPEN' } });
      if (openShift) throw new AppError(400, 'Staff already has an open shift');
      // Both the day and employee locks may have waited. Persist only a timestamp
      // covered by the already-checked day lock, even if the database insert waits again.
      const openedAt=new Date();
      if(lockedDay && taipeiBusinessDay(openedAt).date!==lockedDay)
        throw new AppError(409,'營業日已切換，請重新開班','SHIFT_CROSSED_MIDNIGHT');
      return tx.shift.create({
        data: { tenantId, storeId:scope.storeId,openedAt, staffId: data.staffId, openingCash: data.openingCash ?? 0, notes: data.notes, status: 'OPEN' },
        include: { staff: { select: { id: true, fullName: true, email: true } } },
      });
    };
    return withScopedTransaction(scope,open,'ReadCommitted');
  }

  static async close(id: string, data: CloseShiftDto, scope?:RequestScope) {
    const tenantId = requireTenantId();
    if(scope&&!testFinanceEnabled()){
      // Keep the physical count and transition together with the posting transaction.
      return withScopedTransaction(scope,async tx=>{
        const policy=await activePolicy(tx,scope);
        if(!policy&&await hasEnrolledBefore(tx,scope))throw new AppError(403,'門市政策已停用');
        const [row]=await tx.$queryRaw<{id:string}[]>`SELECT id FROM shifts WHERE tenant_id=${tenantId} AND store_id=${scope.storeId} AND id=${id} FOR UPDATE`;
        if(!row)throw new AppError(404,'Shift not found');
        const shift=await tx.shift.findFirstOrThrow({where:{tenantId,storeId:scope.storeId,id}});
        if(shift.status!=='OPEN')throw new AppError(409,'班別已交班');
        if(policy)await verifyDrawerCount(tx,shift,new Prisma.Decimal(data.closingCash));
        return tx.shift.update({where:{id,tenantId,storeId:scope.storeId,status:'OPEN'},data:{status:'CLOSED',closingCash:data.closingCash,closedAt:new Date(),notes:data.notes??shift.notes}});
      },'ReadCommitted');
    }
    const shift = await prisma.shift.findFirst({ where: { id, tenantId } });
    if (!shift) throw new AppError(404, 'Shift not found');
    if (shift.status === 'CLOSED') throw new AppError(400, 'Shift is already closed');

    try {
      // Preserve the first close even when two requests read the same open row.
      return await prisma.shift.update({
        where: { id, tenantId, status: shift.status },
        data: {
          status: 'CLOSED',
          closingCash: data.closingCash,
          closedAt: new Date(),
          notes: data.notes ?? shift.notes,
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new AppError(409, 'Shift changed before closing; reload and confirm');
      }
      throw error;
    }
  }

  static async delete(id: string, scope?:RequestScope) {
    const tenantId = requireTenantId();
    type ShiftRemoval = Pick<Prisma.TransactionClient,'$queryRaw'> & {shift:{delete(args:{where:{id:string;tenantId:string}}):PromiseLike<unknown>}};
    async function remove(tx:ShiftRemoval) {
      // A concurrent order or settlement needs a foreign-key lock on this shift.
      // Take the row lock before checking history, then read the committed children.
      const [shift] = await tx.$queryRaw<{ status: string }[]>`
        SELECT status FROM shifts WHERE tenant_id = ${tenantId} AND id = ${id} FOR UPDATE`;
      if (!shift) throw new AppError(404, 'Shift not found');
      if (shift.status === 'OPEN') throw new AppError(400, 'Cannot delete an open shift');
      const [history] = await tx.$queryRaw<{ referenced: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM orders WHERE shift_id = ${id})
            OR EXISTS (SELECT 1 FROM daily_settlements WHERE shift_id = ${id}) AS referenced`;
      if (history.referenced) throw new AppError(409, '此班別已有交易或日結紀錄，必須保留');
      await tx.shift.delete({ where: { id, tenantId } });
    }
    if(scope)return withScopedTransaction(scope,async tx=>{
      // Enrolled drawers are audit facts, including a counted but entirely empty shift.
      // Keep the policy lock until the legacy deletion commits (no activation race).
      if(!testFinanceEnabled()&&(await activePolicy(tx,scope)||await hasEnrolledBefore(tx,scope)))
        throw new AppError(409,'已導入正式政策的班別必須保留','SHIFT_AUDIT_REQUIRED');
      await remove(tx);
    },'ReadCommitted');
    return prisma.$transaction(remove,{isolationLevel:'ReadCommitted'});
  }

  static async getReport(id: string) {
    const tenantId = requireTenantId();
    return prisma.$transaction(async tx => {
      const shift = await tx.shift.findFirst({
        where: { id, tenantId },
        include: {
          staff: { select: { id: true, fullName: true } },
          orders: {
            where: { tenantId, ...paidShiftOrders },
            select: { id: true, orderNumber: true, status: true, totalAmount: true, discountAmount: true, createdAt: true,
              payments: { where: { tenantId }, select: { method: true, amount: true } },
            },
          },
        },
      });
      if (!shift) throw new AppError(404, 'Shift not found');

      rejectLegacyRefunds(shift.orders);
      const completed = shift.orders;

      const { totalSales: grossSales, paymentBreakdown: grossByMethod } = aggregateOrderPayments(completed);

      const paidOut = await shiftRefundTotals(tx, tenantId, shift);
      const refundTotal = paidOut.total.toNumber();
      const netTotal = new Prisma.Decimal(grossSales).minus(refundTotal).toNumber();
      const discountTotal = completed.reduce((s, o) => s + Number(o.discountAmount), 0);
      const paymentBreakdown = netTenders(grossByMethod, paidOut.byMethod);
      const cashBalance = new Prisma.Decimal(shift.openingCash).plus(paymentBreakdown.CASH ?? 0).toNumber();

      return {
        shiftId: shift.id,
        staffName: shift.staff.fullName,
        openedAt: shift.openedAt,
        closedAt: shift.closedAt ?? null,
        openingCash: Number(shift.openingCash),
        closingCash: shift.closingCash ? Number(shift.closingCash) : null,
        orderCount: completed.length,
        refundCount: paidOut.count,
        grossSales,
        discountTotal,
        refundTotal,
        netTotal,
        paymentBreakdown,
        cashBalance,
      };
    }, { isolationLevel: 'RepeatableRead' });
  }
}
