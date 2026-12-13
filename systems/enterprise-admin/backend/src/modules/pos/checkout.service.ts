import { generalOrderKind, getTodayPosOrders, getPosOrderById } from '../orders/public';
import { getActivePosShift } from '../shifts/public';
import { listPosStaff } from '../users/public';
import { getPosCategories, listPosProducts, resolvePackagePostingSnapshot } from '../catalog/public';
import { claimReservedSale } from '../inventory/public';
import { scaledInteger } from '../../kernel/common/exact-decimal.generated';
import type { Product } from '@prisma/client';
import { requireCapability } from '../../platform/access/capabilities';
import { requireRequestScope } from '../../platform/access/request-context';
import { activePolicy, guardPostingDay, hasEnrolledBefore } from '../store-policy/public';
import { policyVersion } from '../store-policy/public';
import { tenantContext } from '../../lib/tenant.context';
import { priceExactSale } from './exact-sale';
import { testFinanceEnabled } from '../../lib/test-finance-policy';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../lib/errors';
import { tenantPersistence } from '../../lib/tenant-persistence';
import { InventoryPostingService } from '../../lib/inventory-posting';
import { rethrowReservationPostingError } from '../../lib/stock-posting-error';
import { getCustomerRecommendations, getHotRecommendations, getPosReorderForecast } from '../analytics/public';
import { createPosCustomer, lookupPosCustomer } from '../crm/public';
import { CheckoutDto } from './pos.schema';
import { recordPackageProof } from './package-proof';
import { CheckoutCommandService } from './checkout-command.service';
import { systemClock, taipeiBusinessDay, type Clock } from '../../lib/business-day';
import { assertSaleWindow } from '../../lib/batch-expiry';
import { allocateOrderNumber } from './order-number';
import { v1OrderReceiptSelect, v1PaymentReceiptSelect } from './v1-order-receipt';

function priceLegacySale(dto: CheckoutDto, products: Map<string, Product>, lines: { id: string }[]) {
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

  if (dto.payments && dto.payments.length > 0) {
    const paymentsTotal = dto.payments.reduce((s, p) => s + p.amount, 0);
    if (Math.abs(paymentsTotal - totalAmount) > 0.01) {
      throw new AppError(400, `付款金額合計 ${paymentsTotal} 與訂單金額 ${totalAmount} 不符`);
    }
  }

  const payments = dto.payments?.length ? dto.payments : [{ method: dto.paymentMethod, amount: totalAmount }];
  return { itemsData, totalAmount, orderDiscountAmount, payments, financePolicyVersion: undefined };
}

export class CheckoutService {
  static async checkout(dto: CheckoutDto, clock: Clock = systemClock, intentReservation?: string) {
    const tenant = tenantPersistence();

    return CheckoutCommandService.execute(dto, async (tx, dto, beforeCommit) => {
      const scope = tenantContext.getStore()?.actorId ? requireRequestScope() : null;
      const test = testFinanceEnabled();
      const enrolled = !test && scope ? await activePolicy(tx,scope) : null;
      if(!test && scope && !enrolled && await hasEnrolledBefore(tx,scope))
        throw new AppError(403,'門市政策已停用，請先由負責人重新核准','STORE_POLICY_REVOKED');
      const exactFinance = test || !!enrolled;
      if (test && dto.payments && dto.payments.length > 1) {
        throw new AppError(422, '目前測試退款政策僅支援單一付款來源，請重新選擇付款方式', 'REFUND_SPLIT_TENDER_UNSUPPORTED');
      }
      // 1. Validate shift
      const needsOwnShift = !!enrolled || dto.payloadVersion === 3;
      const shift = await tx.shift.findFirst({ where: tenant.where({ id: dto.shiftId,
        ...(needsOwnShift && scope ? { storeId: scope.storeId, staffId: scope.actorId } : {}) }) });
      if(needsOwnShift && (!shift||shift.status!=='OPEN'))throw new AppError(409,'請確認本人在本店的當班收銀櫃','SHIFT_NOT_OPEN');
      if (!shift) throw new AppError(404, 'Shift not found');
      if (shift.status !== 'OPEN') throw new AppError(400, 'Shift is not open', 'SHIFT_NOT_OPEN');

      // 2. Resolve salesStaffId
      const salesStaffId = dto.salesStaffId ?? shift.staffId;
      if (dto.salesStaffId && !await tx.user.findFirst({
        where: tenant.where({ id: salesStaffId, status: 'active', deletedAt: null }), select: { id: true },
      })) throw new AppError(404, 'Sales staff not found');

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
      const reserved = dto.payloadVersion === 3;
      if (reserved && (!scope || !exactFinance || !dto.customerId || !dto.reservationId || !dto.expectedRevision)) {
        throw new AppError(409, '保留交付需要已確認的門市政策、顧客及保留版本', 'RESERVED_SALE_POLICY_REQUIRED');
      }
      const claim = reserved ? await claimReservedSale(tx, requireRequestScope(), {
        commandId: dto.commandId, reservationId: dto.reservationId!, expectedRevision: dto.expectedRevision!,
        customerId, productId: dto.cartItems[0].productId, quantity: dto.cartItems[0].quantity,
      }) : undefined;
      const { products, lines } = await InventoryPostingService.debitSale(tx, dto.cartItems, clock, claim);
      const { itemsData, totalAmount, orderDiscountAmount, payments, financePolicyVersion } =
        exactFinance ? priceExactSale(dto, products, lines, enrolled ? policyVersion(enrolled.id) : undefined) : priceLegacySale(dto, products, lines);

      if (reserved && scaledInteger(String(totalAmount), 4) !== scaledInteger(dto.expectedAmount!, 4)) {
        throw new AppError(409, '交付金額已變更，請重新確認', 'RESERVED_SALE_PRICE_CHANGED');
      }
      const postedItems = [];
      for (const [index, item] of itemsData.entries()) {
        const selected = dto.cartItems[index];
        if (selected.packageRevisionId && selected.packageCount) {
          const pack = await resolvePackagePostingSnapshot(tx, requireRequestScope(), {productId:item.productId,
            packageRevisionId:selected.packageRevisionId, packageCount:selected.packageCount});
          if (pack.quantity !== item.quantity) throw new AppError(409, '包裝換算與結帳數量不符', 'PACKAGE_QUANTITY_MISMATCH');
          postedItems.push({...item, ...pack});
        } else postedItems.push(item);
      }

      // 5. Allocate after stock waits, using the same clock as fresh FEFO checks.
      // This runs only for a new command and shares its entire transaction.
      const businessDay = taipeiBusinessDay(clock());
      if (needsOwnShift && scope) {
        if(taipeiBusinessDay(shift.openedAt).date !== businessDay.date)
          throw new AppError(409,'跨日請先交班後重新開班','SHIFT_CROSSED_MIDNIGHT');
        await guardPostingDay(tx,scope,businessDay.date);
      }
      // Shift close takes the same row FOR UPDATE. Recheck after stock waits
      // and keep it open until commit, including stores without an active policy.
      const [stillOpen] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM shifts
        WHERE id = ${shift.id} AND tenant_id = ${tenant.tenantId}
          AND store_id = ${shift.storeId} AND staff_id = ${shift.staffId}
          AND status = 'OPEN' FOR SHARE`;
      if (!stillOpen) throw new AppError(409, '班別已交班，請重新確認', 'SHIFT_NOT_OPEN');
      if (needsOwnShift && scope && taipeiBusinessDay(clock()).date !== businessDay.date)
        throw new AppError(409, '營業日已切換，請重新確認', 'SHIFT_CROSSED_MIDNIGHT');
      const { orderNumber, businessDate } = await allocateOrderNumber(tx, businessDay.date);
      beforeCommit(() => assertSaleWindow(lines, clock(), businessDay.date));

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
          totalAmount, financePolicyVersion,
          discountAmount: orderDiscountAmount,
          discountNote: dto.orderDiscountNote,
          shiftId: dto.shiftId,
          salesStaffId,
          items: {
            create: postedItems,
          },
          payments: {
            create: payments.map(p => ({ tenantId: tenant.tenantId, ...p })),
          },
        },
        select: { ...v1OrderReceiptSelect, payments: { select: v1PaymentReceiptSelect } },
      });

      if (dto.payloadVersion === 2) {
        await recordPackageProof(tx, requireRequestScope(), dto.commandId, order.id, postedItems);
      }

      // 8. Log the already-debited stock in the same transaction as the order.
      try {
        await InventoryPostingService.recordSale(tx, order.id, lines, `POS sale — ${orderNumber}`, dto.commandId);
      } catch (error) {
        if (claim) rethrowReservationPostingError(error);
        throw error;
      }

      if (claim) return { ...order, reservation: await claim.record(order.id) };
      return order;
    }, intentReservation);
  }

  // Compatibility for consumers of the original POS service API.
  static getCategories = getPosCategories;
  static getProducts = listPosProducts;
  static getStaff = listPosStaff;
  static lookupCustomer = lookupPosCustomer;
  static createCustomer = createPosCustomer;
  static getRecommendations = getCustomerRecommendations;
  static getHotRecommendations = getHotRecommendations;
  static getReorderForecast = getPosReorderForecast;
  static getActiveShift = getActivePosShift;
  static getTodayOrders = getTodayPosOrders;
  static getOrderById = getPosOrderById;

  static async refundOrder(orderId: string, reason?: string) {
    const tenant = tenantPersistence();

    const scope = tenantContext.getStore()?.actorId ? requireRequestScope() : null;
    return prisma.$transaction(async (tx) => {
      if (scope) await requireCapability(tx, scope, 'manage:pos');
      const order = await tx.order.findFirst({
        where: tenant.where({ id: orderId }),
        include: { items: true },
      });
      if (!order) throw new AppError(404, 'Order not found');
      if (order.financePolicyVersion || (scope && await hasEnrolledBefore(tx, scope))) throw new AppError(409, '請使用此單的逐筆退款登記', 'VERSIONED_REFUND_REQUIRED');
      if (order.status === 'refunded') throw new AppError(400, '此訂單已退款');
      if (order.status !== 'completed') throw new AppError(400, '只能退款已完成的訂單');

      const discountNote = [order.discountNote, reason ? `[退款] ${reason}` : '[退款]'].filter(Boolean).join('\n');
      const result = await tx.order.updateMany({
        where: tenant.where({
          id: orderId, status: 'completed', financePolicyVersion: null,
          // General order fulfilment can be completed before collection. Only
          // exclude a positively linked unpaid order. Unallocated historical
          // rows may lack payment records and retain their legacy treatment.
          NOT: { AND: [
            { orderNumber: null, shiftId: null, paymentStatus: 'unpaid', payments: { none: {} } },
            { OR: [
              { batchAllocations: { some: {} } },
              { checkoutCommands: { some: { kind: generalOrderKind, status: 'SUCCEEDED' as const } } },
            ] },
          ] },
        }),
        data: {
          status: 'refunded',
          discountNote,
        },
      });
      if (result.count !== 1) throw new AppError(409, '未登記退款，請核對原單狀態及收款紀錄');

      // The UPDATE may have waited through the store's first activation.
      // Match the v2 refund lock order (order, then shared policy lock).
      // A subsequent revocation must not reopen this legacy path either.
      if (scope && (await activePolicy(tx, scope) || await hasEnrolledBefore(tx, scope))) {
        throw new AppError(409, '請使用此單的逐筆退款登記', 'VERSIONED_REFUND_REQUIRED');
      }

      // Register the monetary refund only. Receipt of physical goods needs its
      // own validated return operation; never guess lots or release stock here.
      const receipt = await tx.order.findFirstOrThrow({ where: tenant.where({ id: orderId }), select: v1OrderReceiptSelect });
      if (scope) await requireCapability(tx, scope, 'manage:pos');
      return receipt;
    });
  }
}
