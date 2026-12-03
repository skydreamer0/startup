import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../lib/errors';
import { requireTenantId } from '../../lib/tenant.context';
import { aggregateOrderPayments } from '../../lib/order-payment-totals';

import { rejectLegacyRefunds, shiftRefundTotals } from '../../lib/shift-refund-totals';

export interface CreateDailySettlementDto {
  shiftId: string;
  date: string;
  totalSales?: number;
  totalOrders?: number;
  cashAmount?: number;
  cardAmount?: number;
  linePayAmount?: number;
  otherAmount?: number;
  notes?: string;
}

export class DailySettlementService {
  static async getAll(filters?: { shiftId?: string; startDate?: string; endDate?: string }) {
    const tenantId = requireTenantId();

    const where: Record<string, unknown> = { tenantId };

    if (filters?.shiftId) {
      where.shiftId = filters.shiftId;
    }

    if (filters?.startDate || filters?.endDate) {
      const dateFilter: Record<string, Date> = {};
      if (filters.startDate) dateFilter.gte = new Date(filters.startDate);
      if (filters.endDate) dateFilter.lte = new Date(filters.endDate);
      where.date = dateFilter;
    }

    return prisma.dailySettlement.findMany({
      where,
      include: {
        shift: {
          select: {
            id: true,
            status: true,
            openedAt: true,
            closedAt: true,
            staff: { select: { id: true, fullName: true, email: true } },
          },
        },
      },
      orderBy: { date: 'desc' },
    });
  }

  static async getById(id: string) {
    const tenantId = requireTenantId();
    const settlement = await prisma.dailySettlement.findFirst({
      where: { id, tenantId },
      include: {
        shift: {
          include: {
            staff: { select: { id: true, fullName: true, email: true } },
          },
        },
      },
    });
    if (!settlement) throw new AppError(404, 'Daily settlement not found');
    return settlement;
  }

  static async calculate(shiftId: string) {
    const tenantId = requireTenantId();

    return prisma.$transaction(async tx => {
      // Verify shift belongs to tenant
      const shift = await tx.shift.findFirst({ where: { id: shiftId, tenantId } });
      if (!shift) throw new AppError(404, 'Shift not found');

      // Keep the original paid cohort; completed sales with posted refunds still had a gross tender.
      const orders = await tx.order.findMany({
        where: {
          tenantId,
          shiftId,
          OR: [{ status: 'refunded' }, { paymentStatus: 'paid' }, { status: 'completed', paymentStatus: { in: ['partially_refunded', 'refunded'] } }],
        },
        select: {
          totalAmount: true,
          paymentMethod: true,
          status: true,
          payments: { where: { tenantId }, select: { method: true, amount: true } },
        },
      });

      rejectLegacyRefunds(orders);
      const totalOrders = orders.length;
      const group = (method: string) => ['CASH', 'CARD', 'LINE_PAY'].includes(method) ? method : 'OTHER';
      const { totalSales: paid, paymentBreakdown } = aggregateOrderPayments(orders, group);
      const refunds = await shiftRefundTotals(tx, tenantId, shift, group);
      const net = (method: string) => new Prisma.Decimal(paymentBreakdown[method] ?? 0)
        .minus(refunds.byMethod.get(method) ?? 0).toNumber();
      const totalSales = new Prisma.Decimal(paid).minus(refunds.total).toNumber();
      const [cashAmount, cardAmount, linePayAmount, otherAmount] = ['CASH', 'CARD', 'LINE_PAY', 'OTHER'].map(net);

      return {
        shiftId,
        totalOrders,
        totalSales,
        cashAmount,
        cardAmount,
        linePayAmount,
        otherAmount,
      };
    }, { isolationLevel: 'RepeatableRead' });
  }

  static async create(data: CreateDailySettlementDto) {
    const tenantId = requireTenantId();

    // Verify shift belongs to tenant
    const shift = await prisma.shift.findFirst({ where: { id: data.shiftId, tenantId } });
    if (!shift) throw new AppError(404, 'Shift not found');

    return prisma.dailySettlement.create({
      data: {
        tenantId,
        shiftId: data.shiftId,
        date: new Date(data.date),
        totalSales: data.totalSales ?? 0,
        totalOrders: data.totalOrders ?? 0,
        cashAmount: data.cashAmount ?? 0,
        cardAmount: data.cardAmount ?? 0,
        linePayAmount: data.linePayAmount ?? 0,
        otherAmount: data.otherAmount ?? 0,
        notes: data.notes,
      },
      include: {
        shift: {
          select: {
            id: true,
            status: true,
            openedAt: true,
            staff: { select: { id: true, fullName: true, email: true } },
          },
        },
      },
    });
  }

  static async confirm(id: string) {
    const tenantId = requireTenantId();
    const settlement = await prisma.dailySettlement.findFirst({ where: { id, tenantId } });
    if (!settlement) throw new AppError(404, 'Daily settlement not found');
    if (settlement.confirmedAt) throw new AppError(400, 'Settlement is already confirmed');

    try {
      // Confirmation is a one-way transition, not a replaceable timestamp.
      return await prisma.dailySettlement.update({
        where: { id, tenantId, confirmedAt: null },
        data: { confirmedAt: new Date() },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new AppError(409, 'Settlement changed before confirmation; reload and confirm');
      }
      throw error;
    }
  }
}
