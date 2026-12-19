import { orderWire, getTodayPosOrders, getPosOrderById, readTodayOrders, posOrderResponse, readSameOrder } from '../orders/public';
import { requireRequestScope } from '../../platform/access/request-context';
import { requireHeldReceiptScope, type RecoveryRuntime } from '../../platform/recovery/runtime-hold';
import { getActivePosShift } from '../shifts/public';
import { listPosStaff } from '../users/public';
import { getPosCategories, listPosProducts } from '../catalog/public';
import { createPosCustomer, lookupPosCustomer } from '../crm/public';
import { getCustomerRecommendations, getHotRecommendations, getPosReorderForecast } from '../analytics/public';
import { Request, Response, NextFunction } from 'express';
import { checkoutRecoveryContext } from './checkout-intent.service';
import { CheckoutService } from './checkout.service';
import { refundOrderSchema } from './pos.schema';
import { reservedCommand } from './reserved-checkout.generated';
import { CheckoutCommandService } from './checkout-command.service';
import { parseCheckoutContextV1 } from './checkout-context.generated';
import { ReceiptService } from './receipt.service';
import { prisma } from '../../lib/prisma';
import { signAccessToken } from '../../lib/jwt';
import { AppError } from '../../lib/errors';
import { requireTenantId } from '../../lib/tenant.context';

import { tillResponses } from '../../kernel/v1/till.generated';
import { receiptPreviewHandshake as preview } from '../../kernel/v1/receipt-print.generated';
import { catalogWire } from '../../platform/access/catalog-wire';

export class PosController {
  // No auth required — POS kiosk login by employee barcode
  static async staffLogin(req: Request, res: Response, next: NextFunction) {
    try {
      const { employeeCode } = req.body as { employeeCode?: string };
      if (!employeeCode?.trim()) throw new AppError(400, 'employeeCode is required');

      const user = await prisma.user.findFirst({
        where: { employeeCode: employeeCode.trim(), status: 'active', deletedAt: null },
        select: { id: true, fullName: true, email: true },
      });
      if (!user) throw new AppError(401, '找不到員工或帳號已停用');

      const accessToken = signAccessToken({ userId: user.id, email: user.email });
      res.json(tillResponses.login.parse({ success: true, data: { accessToken, user } }));
    } catch (err) { next(err); }
  }

  static async checkout(req: Request, res: Response, next: NextFunction) {
    try {
      const order = await CheckoutService.checkout(req.body, undefined, req.get('X-Checkout-Reservation'));
      if (req.body.payloadVersion === 3) res.set('Cache-Control', 'private, no-store');
      res.status(201).json({ success: true, data: order });
    } catch (err) { next(err); }
  }

  static async getCategories(_req: Request, res: Response, next: NextFunction) {
    try {
      const data = await getPosCategories();
      res.json(tillResponses.categories.parse({ success: true, data: catalogWire(data) }));
    } catch (err) { next(err); }
  }

  static async getProducts(req: Request, res: Response, next: NextFunction) {
    try {
      const query = (req as unknown as Record<string, unknown>).validatedQuery as {
        q?: string; categoryId?: string; inStockOnly?: string;
      } ?? {};
      const data = await listPosProducts(query);
      res.json(tillResponses.products.parse({ success: true, data: catalogWire(data) }));
    } catch (err) { next(err); }
  }

  static async getReservedCheckoutCommand(req: Request, res: Response, next: NextFunction) {
    try {
      const recovery: RecoveryRuntime | undefined = res.locals?.recoveryRuntime;
      if (recovery?.mode === 'RECOVERY_HOLD') requireHeldReceiptScope(recovery, requireRequestScope(), 'POS_CHECKOUT');
      const commandId = String(req.params.commandId).toLowerCase();
      const data = await CheckoutCommandService.getVersionedResult(commandId, 3);
      const saved = reservedCommand.safeParse(data);
      const scope = requireRequestScope();
      if (!saved.success || saved.data.commandId !== commandId || (saved.data.status === 'SUCCEEDED' &&
        (saved.data.result.tenantId !== scope.tenantId || saved.data.result.salesStaffId !== scope.actorId))) {
        throw new AppError(500, '交付結果待查回', 'COMMAND_UNKNOWN');
      }
      res.set('Cache-Control', 'private, no-store').json({ success: true, data });
    } catch (err) { next(err); }
  }

  static async getPackageCheckoutCommand(req: Request, res: Response, next: NextFunction) {
    try {
      const recovery: RecoveryRuntime | undefined = res.locals?.recoveryRuntime;
      if (recovery?.mode === 'RECOVERY_HOLD') requireHeldReceiptScope(recovery, requireRequestScope(), 'POS_CHECKOUT');
      const data = await CheckoutCommandService.getPackageResult(String(req.params.commandId).toLowerCase());
      res.json({ success: true, data });
    } catch (err) { next(err); }
  }

  static async getCheckoutCommand(req: Request, res: Response, next: NextFunction) {
    try {
      const commandId = Array.isArray(req.params.commandId) ? req.params.commandId[0] : req.params.commandId;
      const data = await CheckoutCommandService.getResult(commandId);
      res.json({ success: true, data });
    } catch (err) { next(err); }
  }

  static async getCheckoutContext(req: Request, res: Response, next: NextFunction) {
    try {
      const identity = parseCheckoutContextV1({ tenantId: requireTenantId(), userId: req.user!.userId });
      res.json({ success: true, data: { ...identity, ...await checkoutRecoveryContext() } });
    } catch (err) { next(err); }
  }

  static async getStaff(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await listPosStaff();
      res.json(tillResponses.staff.parse({ success: true, data: data.map(({ id, fullName }) => ({ id, fullName, email: '' })) }));
    } catch (err) { next(err); }
  }

  static async lookupCustomer(req: Request, res: Response, next: NextFunction) {
    try {
      const query = (req as unknown as Record<string, unknown>).validatedQuery as { q: string };
      const data = await lookupPosCustomer(query.q);
      res.json(tillResponses.customer.parse({ success: true, data: catalogWire(data) }));
    } catch (err) { next(err); }
  }

  static async createCustomer(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await createPosCustomer(req.body as { phone: string; name?: string });
      res.status(201).json(tillResponses.created.parse({ success: true, data: catalogWire(data) }));
    } catch (err) { next(err); }
  }

  static async getRecommendations(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = Array.isArray(req.params.customerId)
        ? req.params.customerId[0]
        : req.params.customerId;
      const data = await getCustomerRecommendations(customerId);
      res.json(tillResponses.due.parse({ success: true, data: catalogWire(data) }));
    } catch (err) { next(err); }
  }

  static async getHotRecommendations(_req: Request, res: Response, next: NextFunction) {
    try {
      const data = await getHotRecommendations();
      res.json(tillResponses.hot.parse({ success: true, data: catalogWire(data) }));
    } catch (err) { next(err); }
  }

  static async getReorderForecast(req: Request, res: Response, next: NextFunction) {
    try {
      const { limit: requested } = (req as unknown as { validatedQuery: { limit?: string } }).validatedQuery;
      const limit = requested === undefined ? undefined : Number(requested);
      const data = await getPosReorderForecast(limit);
      res.json(tillResponses.forecast.parse({ success: true, data: catalogWire(data) }));
    } catch (err) { next(err); }
  }

  static async getActiveShift(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await getActivePosShift(requireRequestScope());
      res.json(tillResponses.active.parse({ success: true, data: catalogWire(data) }));
    } catch (err) { next(err); }
  }

  static async getReceipt(req: Request, res: Response, next: NextFunction) {
    try {
      const orderId = Array.isArray(req.params.orderId)
        ? req.params.orderId[0]
        : req.params.orderId;
      // Older POS clients automatically send the bytes and pulse a drawer.
      // Only the print preview needs negotiation. Sale recovery is unchanged.
      res.setHeader('Cache-Control', 'private, no-store');
      res.vary(preview.header);
      if (req.get(preview.header) !== preview.version) {
        throw new AppError(409, '此版收銀機無法確認收據預覽，請更新後再列印', 'RECEIPT_PREVIEW_REQUIRED');
      }
      const buffer = await ReceiptService.generateBuffer(orderId);
      res.setHeader('Access-Control-Expose-Headers', preview.header);
      res.setHeader(preview.header, preview.version);
      res.json(tillResponses.receipt.parse({ success: true, data: { buffer } }));
    } catch (err) { next(err); }
  }

  static async getTodayOrders(req: Request, res: Response, next: NextFunction) {
    try {
      const shiftId = typeof req.query.shiftId === 'string' ? req.query.shiftId : undefined;
      const data = await getTodayPosOrders(shiftId);
      res.set('Cache-Control', 'private, no-store').json(readTodayOrders(orderWire(data), shiftId));
    } catch (err) { next(err); }
  }

  static async getOrderById(req: Request, res: Response, next: NextFunction) {
    try {
      const orderId = Array.isArray(req.params.orderId) ? req.params.orderId[0] : req.params.orderId;
      const data = await getPosOrderById(orderId);
      const body = posOrderResponse.parse(orderWire(data));
      res.set('Cache-Control', 'private, no-store').json(readSameOrder(body, orderId));
    } catch (err) { next(err); }
  }

  static async refundOrder(req: Request, res: Response, next: NextFunction) {
    try {
      const { orderId } = refundOrderSchema.params.parse(req.params);
      const { reason } = req.body as { reason?: string };
      const data = await CheckoutService.refundOrder(orderId, reason);
      res.json({ success: true, data: req.user?.permissions?.includes('read:crm') ? data : { ...data, shippingAddress: null } });
    } catch (err) { next(err); }
  }
}
