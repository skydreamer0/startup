import { checkoutRecoveryPathV2 } from '../../../packages/contracts/src/v2/checkout-recovery';
import api from './client';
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

export const posApi = {
  getCategories: () =>
    api.get<ApiSuccess<NonNullable<PosProduct['category']>[]>>('/pos/categories'),

  getProducts: (q?: string, categoryId?: string, inStockOnly = true) =>
    api.get<ApiSuccess<PosProduct[]>>('/pos/products', {
      params: { q, categoryId, inStockOnly: inStockOnly ? 'true' : 'false' },
    }),

  getStaff: () =>
    api.get<ApiSuccess<PosStaff[]>>('/pos/staff'),

  lookupCustomer: (q: string) =>
    api.get<ApiSuccess<PosCustomerLookup | null>>('/pos/customer-lookup', {
      params: { q },
    }),

  createCustomer: (payload: { phone: string; name?: string }) =>
    api.post<ApiSuccess<PosCustomerLookup>>('/pos/customers', payload),

  getRecommendations: (customerId: string) =>
    api.get<ApiSuccess<PosRecommendation[]>>(`/pos/recommendations/${customerId}`),

  getHotRecommendations: () =>
    api.get<ApiSuccess<PosRecommendation[]>>('/pos/recommendations'),

  getReorderForecast: (limit = 20) =>
    api.get<ApiSuccess<ReorderForecastItem[]>>('/pos/reorder-forecast', {
      params: { limit },
    }),

  getActiveShift: (signal?: AbortSignal) =>
    api.get<ApiSuccess<ActiveShift | null>>('/pos/shift/active',
      signal ? { signal, timeout: 10_000, headers: { 'Cache-Control': 'no-store' } } : undefined),

  checkout: (payload: CheckoutPayload) => {
    if (![undefined, 1, 2].includes(payload.payloadVersion) || 'reservationId' in payload)
      throw Error('Unsupported cart checkout');
    return api.post<ApiSuccess<CheckoutResult>>(payload.payloadVersion === 2 ? '/pos/package-checkouts' : '/pos/checkout', payload);
  },

  listPickupReservations: async (after: string | undefined, signal: AbortSignal) =>
    pickupReplies.page(await api.get<unknown>('/inventory/operations/reservations', {
      params: { state: 'open', after }, signal, timeout: 10_000, headers: { 'Cache-Control': 'no-store' },
    }), after),

  getPickupReservation: async (id: string, signal: AbortSignal) =>
    pickupReplies.detail(await api.get<unknown>('/inventory/operations/reservations/' + encodeURIComponent(id), {
      signal, timeout: 10_000, headers: { 'Cache-Control': 'no-store' },
    })),

  checkoutReserved: async (payload: ReservedPayload) => {
    // Reject a misrouted body without rewriting a stored command.
    reservedCheckoutSchema.body.parse(payload);
    return pickupReplies.sale(await api.post<unknown>('/pos/reserved-checkouts', payload, { timeout: 20_000 }));
  },

  getReservedCheckoutCommand: async (commandId: string) => {
    const id = reservedLookupSchema.params.parse({ commandId }).commandId;
    return pickupReplies.command(await api.get<unknown>('/pos/reserved-checkouts/' + encodeURIComponent(id),
      { timeout: 10_000, headers: { 'Cache-Control': 'no-store' } }));
  },

  getPackageCheckoutCommand: (commandId: string) =>
    api.get<ApiSuccess<CheckoutCommandResult>>('/pos/package-checkouts/' + encodeURIComponent(commandId)),

  getCheckoutCommand: (commandId: string) =>
    api.get<ApiSuccess<CheckoutCommandResult>>(checkoutRecoveryPathV2({ resultVersion: 1, commandId })),

  getCheckoutContext: () =>
    api.get<ApiSuccess<CheckoutContext>>('/pos/checkout-context'),

  getReceipt: (orderId: string) =>
    api.get<ApiSuccess<{ buffer: string }>>(`/pos/receipt/${orderId}`),

  getTodayOrders: (shiftId?: string) =>
    api.get<ApiSuccess<PosOrderSummary[]>>('/pos/orders/today', {
      params: shiftId ? { shiftId } : undefined,
    }),

  getOrderById: (orderId: string, signal?: AbortSignal) =>
    api.get<ApiSuccess<PosOrderSummary>>(`/pos/orders/${encodeURIComponent(orderId)}`, { signal, headers: { 'Cache-Control': 'no-store' } }),

  refundOrder: (orderId: string, reason?: string) =>
    api.post<ApiSuccess<PosOrderSummary>>(`/pos/orders/${orderId}/refund`, { reason }),

  openShift: (staffId: string, openingCash = 0) =>
    api.post<ApiSuccess<ActiveShift>>('/shifts', { staffId, openingCash }),

  closeShift: (shiftId: string, closingCash = 0) =>
    api.patch<ApiSuccess<ActiveShift>>(`/shifts/${shiftId}/close`, { closingCash }),

  getShiftReport: (shiftId: string) =>
    api.get<ApiSuccess<ShiftReport>>(`/shifts/${shiftId}/report`),
};
