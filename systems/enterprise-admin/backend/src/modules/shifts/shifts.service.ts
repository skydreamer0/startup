import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../lib/errors';
import { requireTenantId } from '../../lib/tenant.context';
import { aggregateOrderPayments } from '../../lib/order-payment-totals';

import { shiftRefundTotals } from './shift-refund-totals';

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

  static async create(data: CreateShiftDto) {
    const tenantId = requireTenantId();
    return prisma.$transaction(async tx => {
      // Serialize open requests for this employee even before the first shift exists.
      const staff = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM users WHERE tenant_id = ${tenantId} AND id = ${data.staffId}
          AND deleted_at IS NULL AND status = 'active' FOR UPDATE`;
      if (staff.length === 0) throw new AppError(404, 'Active staff member not found');

      const openShift = await tx.shift.findFirst({ where: { tenantId, staffId: data.staffId, status: 'OPEN' } });
      if (openShift) throw new AppError(400, 'Staff already has an open shift');
      return tx.shift.create({
        data: { tenantId, staffId: data.staffId, openingCash: data.openingCash ?? 0, notes: data.notes, status: 'OPEN' },
        include: { staff: { select: { id: true, fullName: true, email: true } } },
      });
    }, { isolationLevel: 'ReadCommitted' });
  }

  static async close(id: string, data: CloseShiftDto) {
    const tenantId = requireTenantId();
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

  static async delete(id: string) {
    const tenantId = requireTenantId();
    return prisma.$transaction(async tx => {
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
    }, { isolationLevel: 'ReadCommitted' });
  }

  static async getReport(id: string) {
    const tenantId = requireTenantId();
    return prisma.$transaction(async tx => {
      const shift = await tx.shift.findFirst({
        where: { id, tenantId },
        include: {
          staff: { select: { id: true, fullName: true } },
          orders: {
            where: { status: { in: ['completed', 'refunded'] } },
            select: { id: true, orderNumber: true, status: true, totalAmount: true, discountAmount: true, paymentMethod: true, createdAt: true,
              payments: { where: { tenantId }, select: { method: true, amount: true } },
            },
          },
        },
      });
      if (!shift) throw new AppError(404, 'Shift not found');

      const completed = shift.orders.filter((o) => o.status === 'completed');
      const refunded = shift.orders.filter((o) => o.status === 'refunded');

      const { totalSales: grossSales, paymentBreakdown } = aggregateOrderPayments(completed);

      const paidOut = await shiftRefundTotals(tx, tenantId, shift);
      // Legacy status-only arithmetic remains separate from #260's posted tender facts.
      const legacyRefund = refunded.reduce((s, o) => s + Number(o.totalAmount), 0);
      const refundTotal = paidOut.total.plus(legacyRefund).toNumber();
      const netTotal = new Prisma.Decimal(grossSales).minus(refundTotal).toNumber();
      const discountTotal = completed.reduce((s, o) => s + Number(o.discountAmount), 0);
      const cashIn = paymentBreakdown['CASH'] ?? 0;
      const cashBalance = new Prisma.Decimal(shift.openingCash).plus(cashIn).minus(legacyRefund).minus(paidOut.byMethod.get('CASH') ?? 0).toNumber();

      return {
        shiftId: shift.id,
        staffName: shift.staff.fullName,
        openedAt: shift.openedAt,
        closedAt: shift.closedAt ?? null,
        openingCash: Number(shift.openingCash),
        closingCash: shift.closingCash ? Number(shift.closingCash) : null,
        orderCount: completed.length,
        refundCount: refunded.length + paidOut.count,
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
