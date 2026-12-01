import { prisma } from '../../lib/prisma';
import type { Prisma } from '@prisma/client';
import { AppError } from '../../lib/errors';
import { tenantPersistence } from '../../lib/tenant-persistence';
import { InventoryPostingService } from '../../lib/inventory-posting';
import { getCustomerRecommendations, getHotRecommendations, getPosReorderForecast } from '../analytics/public';
import { createPosCustomer, lookupPosCustomer } from '../crm/public';
import { findPosProducts } from './catalog-stock';
import { CheckoutDto } from './pos.schema';
import { CheckoutCommandService } from './checkout-command.service';
import { systemClock, taipeiBusinessDay, type Clock } from '../../lib/business-day';
import { allocateOrderNumber } from './order-number';

export class CheckoutService {
  static async checkout(dto: CheckoutDto, clock: Clock = systemClock) {
    const tenant = tenantPersistence();

    return CheckoutCommandService.execute(dto, async (tx, dto) => {
      // 1. Validate shift
      const shift = await tx.shift.findFirst({ where: tenant.where({ id: dto.shiftId }) });
      if (!shift) throw new AppError(404, 'Shift not found');
      if (shift.status !== 'OPEN') throw new AppError(400, 'Shift is not open');

      // 2. Resolve salesStaffId
      const salesStaffId = dto.salesStaffId ?? shift.staffId;

      // 3. Resolve customer (WALK_IN fallback)
      let customerId = dto.customerId;
      if (customerId) {
        const customer = await tx.customer.findFirst({
          where: tenant.where({ id: customerId }),
          select: { id: true },
        });
        if (!customer) throw new AppError(404, 'Customer not found');
      } else {
        const walkIn = await tx.customer.findFirst({ where: tenant.where({ phone: 'WALK_IN' }) });
        if (!walkIn) throw new AppError(500, 'WALK_IN system customer not seeded');
        customerId = walkIn.id;
      }

      // 4. Claim aggregate product demand before processing the original price lines.
      const { products, lines } = await InventoryPostingService.debitSale(tx, dto.cartItems, clock);
      let subtotal = 0;
      const itemsData: {
        id: string;
        productId: string;
        quantity: number;
        unitPrice: number;
        discountRate: number;
        finalUnitPrice: number;
      }[] = [];

      for (const [index, cartItem] of dto.cartItems.entries()) {
        const product = products.get(cartItem.productId)!;

        const discountRate = cartItem.discountRate ?? 0;
        const retailPrice = Number(product.retailPrice);
        const finalUnitPrice = retailPrice * (1 - discountRate / 100);
        subtotal += finalUnitPrice * cartItem.quantity;

        itemsData.push({
          id: lines[index].id,
          productId: cartItem.productId,
          quantity: cartItem.quantity,
          unitPrice: retailPrice,
          discountRate,
          finalUnitPrice,
        });
      }

      const orderDiscountAmount = dto.orderDiscountAmount ?? 0;
      const totalAmount = Math.max(0, subtotal - orderDiscountAmount);

      // 5. Allocate after stock waits, using the same clock as fresh FEFO checks.
      // This runs only for a new command and shares its entire transaction.
      const businessDay = taipeiBusinessDay(clock());
      const { orderNumber, businessDate } = await allocateOrderNumber(tx, businessDay.date);

      // 6. Validate split payments if provided
      if (dto.payments && dto.payments.length > 0) {
        const paymentsTotal = dto.payments.reduce((s, p) => s + p.amount, 0);
        if (Math.abs(paymentsTotal - totalAmount) > 0.01) {
          throw new AppError(400, `付款金額合計 ${paymentsTotal} 與訂單金額 ${totalAmount} 不符`);
        }
      }

      // 7. Create Order + OrderItems
      const order = await tx.order.create({
        data: {
          tenantId: tenant.tenantId,
          customerId,
          orderNumber,
          businessDate,
          orderType: 'WALK_IN',
          status: 'completed',
          paymentStatus: 'paid',
          paymentMethod: dto.paymentMethod,
          totalAmount,
          discountAmount: orderDiscountAmount,
          discountNote: dto.orderDiscountNote,
          shiftId: dto.shiftId,
          salesStaffId,
          items: {
            create: itemsData.map((item) => ({
              id: item.id,
              productId: item.productId,
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              discountRate: item.discountRate,
              finalUnitPrice: item.finalUnitPrice,
            })),
          },
          payments: {
            create: (dto.payments?.length ? dto.payments : [{ method: dto.paymentMethod, amount: totalAmount }]).map((p) => ({
              tenantId: tenant.tenantId,
              method: p.method,
              amount: p.amount,
            })),
          },
        },
        include: { items: true, payments: true },
      });

      // 8. Log the already-debited stock in the same transaction as the order.
      await InventoryPostingService.recordSale(tx, order.id, lines, `POS sale — ${orderNumber}`);

      return order;
    });
  }

  static async getCategories() {
    const tenant = tenantPersistence();
    return prisma.productCategory.findMany({
      where: tenant.where(),
      select: { id: true, name: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  }

  static async getProducts(filters: { q?: string; categoryId?: string; inStockOnly?: string }) {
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

  static async getStaff() {
    const tenant = tenantPersistence();
    return prisma.user.findMany({
      where: tenant.where({ status: 'active', deletedAt: null }),
      select: { id: true, fullName: true, email: true, employeeCode: true },
      orderBy: { fullName: 'asc' },
    });
  }

  // Existing service callers retain the POS contract while HTTP uses the owning modules directly.
  static lookupCustomer = lookupPosCustomer;
  static createCustomer = createPosCustomer;
  static getRecommendations = getCustomerRecommendations;
  static getHotRecommendations = getHotRecommendations;
  static getReorderForecast = getPosReorderForecast;

  static async getActiveShift() {
    const tenant = tenantPersistence();
    return prisma.shift.findFirst({
      where: tenant.where({ status: 'OPEN' }),
      include: { staff: { select: { id: true, fullName: true } } },
      orderBy: { openedAt: 'desc' },
    });
  }

  static async getTodayOrders(shiftId?: string, clock: Clock = systemClock) {
    const tenant = tenantPersistence();
    const { start, end } = taipeiBusinessDay(clock());
    return prisma.order.findMany({
      where: tenant.where({
        createdAt: { gte: start, lt: end },
        ...(shiftId ? { shiftId } : {}),
      }),
      include: {
        items: {
          include: { product: { select: { id: true, name: true, sku: true } } },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  static async getOrderById(orderId: string) {
    const tenant = tenantPersistence();
    const order = await prisma.order.findFirst({
      where: tenant.where({ id: orderId }),
      include: {
        items: {
          include: {
            product: { select: { id: true, name: true, sku: true } },
            batchAllocations: {
              where: tenant.where(),
              include: { batch: { select: { id: true, batchNumber: true, expiryDate: true } } },
            },
          },
        },
      },
    });
    if (!order) throw new AppError(404, 'Order not found');
    return order;
  }

  static async refundOrder(orderId: string, reason?: string) {
    const tenant = tenantPersistence();

    return prisma.$transaction(async (tx) => {
      const order = await tx.order.findFirst({
        where: tenant.where({ id: orderId }),
        include: { items: true },
      });
      if (!order) throw new AppError(404, 'Order not found');
      if (order.status === 'refunded') throw new AppError(400, '此訂單已退款');
      if (order.status !== 'completed') throw new AppError(400, '只能退款已完成的訂單');

      const discountNote = [order.discountNote, reason ? `[退款] ${reason}` : '[退款]'].filter(Boolean).join('\n');
      const result = await tx.order.updateMany({
        where: tenant.where({ id: orderId, status: 'completed' }),
        data: {
          status: 'refunded',
          discountNote,
        },
      });
      if (result.count !== 1) throw new AppError(409, '訂單狀態已變更，請重新確認');

      // Register the monetary refund only. Receipt of physical goods needs its
      // own validated return operation; never guess lots or release stock here.
      return tx.order.findFirstOrThrow({ where: tenant.where({ id: orderId }), include: { items: true } });
    });
  }
}
