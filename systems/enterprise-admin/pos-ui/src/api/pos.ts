import { receiptPreviewHandshake as preview } from '../../../packages/contracts/src/v1/receipt-print';
import { parseCheckoutContextV1 } from '../../../packages/contracts/src/v1/checkout-context';
import { parseCommandId } from '../../../packages/contracts/src/common/command-metadata';
import {
  closeShiftV1, getCheckoutCommandV1, getCheckoutContextV1, getPackageCheckoutV2, openShiftV1,
  postCheckoutV1, postPackageCheckoutV2, readShiftReportV1, registerLegacyRefundV1,
  createPosCustomerV1, listPosCategoriesV1, listPosProductsV1, listPosStaffV1, lookupPosCustomerV1,
  readActivePosShiftV1, readDueProductsV1, readHotProductsV1, readPosOrderV1, readPosReceiptV1,
  readPosReorderForecastV1, readTodayOrdersV1,
  listReservationsV2, readReservationV2, postReservedSaleV3, recoverReservedSaleV3,
} from './contract-client.generated';
import {
  closeShiftBody, openShiftBody, readClosedShift, readOpenedShift, readShiftReport, registerId,
} from '../../../packages/contracts/src/v1/register';
import {
  createPosCustomerSchema, customerLookupSchema, customerRecommendationsSchema, forecastQuery, posProductsSchema,
  readTill, receiptParams, tillCompat, tillResponses,
} from '../../../packages/contracts/src/v1/till';
import { readCatalog, requireV1Reply } from '../../../packages/contracts/src/v1/catalog';
import { posOrderResponse, readTodayOrders, readSameOrder, verifyOrderJoins } from '../../../packages/contracts/src/v1/orders';
import { checkoutCommandQuerySchema, checkoutIntent, checkoutSchema, packageCheckoutSchema, readRefundOrder, refundOrderSchema } from '../../../packages/contracts/src/v1/checkout-command';
import { checkoutResponseDataV1, readCheckoutCommandV1, readCheckoutSaleV1 } from '../../../packages/contracts/src/v1/checkout-result';
import { pickupReplies } from './reservationReply';
import { reservedCheckoutSchema, reservedLookupSchema } from '../../../packages/contracts/src/v2/reserved-checkout';
import type { ReservedPayload } from '../services/reservedCheckout';
import type {
  PosProduct,
  PosStaff,
  ActiveShift,
  CheckoutPayload,
  CheckoutResult,
  PosOrderSummary,
  ShiftReport,
  PosCustomerLookup,
  PosRecommendation,
  ReorderForecastItem,
  ReorderUrgency,
  ApiSuccess,
  CheckoutCommandResult,
  CheckoutContext,
} from '@pharmasaas/types';

export type { PosProduct, PosStaff, ActiveShift, CheckoutPayload, CheckoutResult, PosOrderSummary, ShiftReport, PosCustomerLookup, PosRecommendation, ReorderForecastItem, ReorderUrgency };

// Validate routing only. The backend still owns full request validation and
// normalization. A replay sends the original object, including its key order.
const checkoutVersion = checkoutSchema.body.pick({
  commandId: true, version: true, resultVersion: true, payloadVersion: true, schemaVersion: true,
});
function checkoutCart(payload: CheckoutPayload, reservationToken?: string) {
  if (![undefined, 1, 2].includes(payload.payloadVersion) || 'reservationId' in payload) throw new Error('Unsupported cart checkout');
  checkoutIntent.parse(payload);
  payload.payments?.forEach(entry => checkoutIntent.parse(entry));
  if (payload.payloadVersion === 2) {
    checkoutCommandQuerySchema.params.parse(payload);
    packageCheckoutSchema.body.shape.cartItems.parse(payload.cartItems);
  } else {
    checkoutVersion.parse(payload);
    for (const line of payload.cartItems) checkoutIntent.parse(line);
  }
  const send = payload.payloadVersion === 2 ? postPackageCheckoutV2 : postCheckoutV1;
  const options = reservationToken ? { headers: { 'X-Checkout-Reservation': reservationToken } } : undefined;
  return send(payload, options).then(response => {
    if (response.status !== 200 && response.status !== 201) throw new Error('Unconfirmed checkout');
    const data: ApiSuccess<CheckoutResult> = readCheckoutSaleV1(response.data, payload.payloadVersion ?? 1);
    return { ...response, data };
  });
}

async function readCheckout(commandId: string, requestVersion: 1 | 2) {
  const id = checkoutCommandQuerySchema.params.parse({ commandId }).commandId;
  const response = requestVersion === 2
    ? await getPackageCheckoutV2({ commandId: id })
    : await getCheckoutCommandV1({ commandId: parseCommandId(id) });
  if (response.status !== 200) throw new Error('Unconfirmed checkout lookup');
  const data: ApiSuccess<CheckoutCommandResult> = readCheckoutCommandV1(response.data, id, requestVersion);
  return { ...response, data };
}

export const posApi = {
  getCategories: async () => {
    const response = await listPosCategoriesV1();
    return { ...response, data: readTill(tillResponses.categories, response) };
  },

  getProducts: async (q?: string, categoryId?: string, inStockOnly = true) => {
    const params = posProductsSchema.query.parse({ q, categoryId, inStockOnly: inStockOnly ? 'true' : 'false' });
    const response = await listPosProductsV1({ params });
    const data: ApiSuccess<PosProduct[]> = readTill(tillCompat.products, response);
    if (data.data.some(row => (params.categoryId && row.category?.id !== params.categoryId)
        || (inStockOnly && row.stockQuantity <= 0))) throw new Error('商品與查詢範圍不符');
    return { ...response, data };
  },

  getStaff: async (signal?: AbortSignal) => {
    const response = await listPosStaffV1(signal ? { signal } : undefined);
    const data: ApiSuccess<PosStaff[]> = readTill(tillCompat.staff, response);
    return { ...response, data };
  },

  lookupCustomer: async (q: string) => {
    const params = customerLookupSchema.query.parse({ q });
    const response = await lookupPosCustomerV1({ params });
    const data: ApiSuccess<PosCustomerLookup | null> = readTill(tillResponses.customer, response);
    if (data.data && data.data.id !== params.q && !data.data.phone?.includes(params.q)) {
      throw new Error('查回會員與識別碼或電話不符');
    }
    return { ...response, data };
  },

  createCustomer: async (payload: { phone: string; name?: string }) => {
    const requested = createPosCustomerSchema.body.parse(payload);
    const response = await createPosCustomerV1(requested);
    const data: ApiSuccess<PosCustomerLookup> = readTill(tillResponses.created, response, 201);
    if (data.data.phone !== requested.phone || (requested.name && data.data.name !== requested.name)) {
      throw new Error('新增會員回條與送出內容不符，請先查詢');
    }
    return { ...response, data };
  },

  getRecommendations: async (customerId: string) => {
    const params = customerRecommendationsSchema.params.parse({ customerId });
    const response = await readDueProductsV1(params);
    const data: ApiSuccess<PosRecommendation[]> = readTill(tillResponses.due, response);
    return { ...response, data };
  },

  getHotRecommendations: async () => {
    const response = await readHotProductsV1();
    const data: ApiSuccess<PosRecommendation[]> = readTill(tillResponses.hot, response);
    return { ...response, data };
  },

  getReorderForecast: async (limit = 20) => {
    forecastQuery.parse({ limit: String(limit) });
    const response = await readPosReorderForecastV1({ params: { limit } });
    const data: ApiSuccess<ReorderForecastItem[]> = readTill(tillResponses.forecast, response);
    if (data.data.length > limit) throw new Error('補貨筆數超過查詢上限');
    return { ...response, data };
  },

  getActiveShift: async (signal?: AbortSignal) => {
    const response = await readActivePosShiftV1({ signal, timeout: signal ? 10_000 : 15_000, headers: { 'Cache-Control': 'no-store' } });
    const data: ApiSuccess<ActiveShift | null> = readTill(tillResponses.active, response);
    return { ...response, data };
  },

  checkout: checkoutCart,

  listPickupReservations: async (after: string | undefined, signal: AbortSignal) =>
    pickupReplies.page(await listReservationsV2({
      params: { state: 'open', after }, signal, timeout: 10_000, headers: { 'Cache-Control': 'no-store' },
    }), after),

  getPickupReservation: async (id: string, signal: AbortSignal) =>
    pickupReplies.detail(await readReservationV2({ reservationId: id }, {
      signal, timeout: 10_000, headers: { 'Cache-Control': 'no-store' },
    })),

  checkoutReserved: async (payload: ReservedPayload) => {
    // Reject a misrouted body without rewriting a stored command.
    reservedCheckoutSchema.body.parse(payload);
    return pickupReplies.sale(await postReservedSaleV3(payload, { timeout: 20_000 }));
  },

  getReservedCheckoutCommand: async (commandId: string) => {
    const id = reservedLookupSchema.params.parse({ commandId }).commandId;
    return pickupReplies.command(await recoverReservedSaleV3({ commandId: id },
      { timeout: 10_000, headers: { 'Cache-Control': 'no-store' } }));
  },

  getPackageCheckoutCommand: (commandId: string) => readCheckout(commandId, 2),

  getCheckoutCommand: (commandId: string) => readCheckout(commandId, 1),

  getCheckoutContext: async () => {
    const response = await getCheckoutContextV1();
    const raw = response.data;
    if (response.status !== 200 || !raw || typeof raw !== 'object' || !('success' in raw)
        || raw.success !== true || !('data' in raw)) throw new Error('Unconfirmed checkout identity');
    const context = checkoutResponseDataV1({ ...raw, success: true, data: raw.data }, 1);
    const identity = parseCheckoutContextV1(context);
    const { checkoutRecoveryVersion, checkoutDraftWatermark, canReconcileCheckout } = context as Record<string, unknown>;
    type Context = CheckoutContext & { checkoutRecoveryVersion?: 2; checkoutDraftWatermark?: string; canReconcileCheckout?: boolean };
    let validated: Context = identity;
    if (checkoutRecoveryVersion !== undefined || checkoutDraftWatermark !== undefined || canReconcileCheckout !== undefined) {
      if (checkoutRecoveryVersion !== 2 || typeof checkoutDraftWatermark !== 'string' || !checkoutDraftWatermark
          || typeof canReconcileCheckout !== 'boolean') throw new Error('Unconfirmed checkout recovery protocol');
      validated = { ...identity, checkoutRecoveryVersion, checkoutDraftWatermark, canReconcileCheckout };
    }
    const data: ApiSuccess<Context> = { success: true, data: validated };
    return { ...response, data };
  },

  getReceipt: async (orderId: string) => {
    const response = await readPosReceiptV1(receiptParams.parse({ orderId }), {
      headers: { [preview.header]: preview.version }, timeout: 10_000,
    });
    if (response.headers?.[preview.header] !== preview.version) {
      throw new Error('無法確認收據預覽版本，請先核對原單');
    }
    return { ...response, data: readTill(tillResponses.receipt, response) };
  },

  getTodayOrders: async (shiftId?: string) => {
    const response = await readTodayOrdersV1({ params: shiftId ? { shiftId } : undefined });
    if (response.status !== 200) throw new Error('今日訂單查詢未確認');
    requireV1Reply(response.data);
    verifyOrderJoins((response.data as { data: unknown }).data);
    const data: ApiSuccess<PosOrderSummary[]> = readTodayOrders(response.data, shiftId);
    return { ...response, data };
  },

  getOrderById: async (orderId: string, signal?: AbortSignal) => {
    const response = await readPosOrderV1({ orderId }, { signal, headers: { 'Cache-Control': 'no-store' } });
    if (response.status !== 200) throw new Error('訂單查詢未確認');
    const data: ApiSuccess<PosOrderSummary> = readSameOrder(readCatalog(posOrderResponse, response.data), orderId);
    verifyOrderJoins((response.data as { data: unknown }).data);
    return { ...response, data };
  },

  refundOrder: async (orderId: string, reason?: string) => {
    const id = refundOrderSchema.params.parse({ orderId }).orderId;
    const body = refundOrderSchema.body.parse({ reason });
    const response = await registerLegacyRefundV1({ orderId: id }, body, { timeout: 15_000 });
    if (response.status !== 200) throw new Error('Unconfirmed refund');
    return { ...response, data: readRefundOrder(response.data, id) };
  },

  openShift: async (staffId: string, openingCash = 0) => {
    const body = openShiftBody.parse({ staffId, openingCash });
    const response = await openShiftV1(body, { timeout: 15000 });
    const data: ApiSuccess<ActiveShift> = readOpenedShift(response, body);
    return { ...response, data };
  },

  closeShift: async (shiftId: string, closingCash = 0) => {
    const { id } = registerId.parse({ id: shiftId });
    const body = closeShiftBody.parse({ closingCash });
    const response = await closeShiftV1({ id }, body, { timeout: 15000 });
    // The close route returns the drawer and no staff relation.
    const data: ApiSuccess<Pick<ActiveShift, 'id' | 'status' | 'openedAt'>> = readClosedShift(response, id, body);
    return { ...response, data };
  },

  getShiftReport: async (shiftId: string) => {
    const { id } = registerId.parse({ id: shiftId });
    const response = await readShiftReportV1({ id });
    const data: ApiSuccess<ShiftReport> = readShiftReport(response, id);
    return { ...response, data };
  },
};
