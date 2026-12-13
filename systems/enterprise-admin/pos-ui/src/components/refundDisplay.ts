import type { QueryClient } from '@tanstack/react-query';
import type { PosOrderSummary } from '../api/pos';

// Legacy and keyed refunds can commit despite a lost reply. Drop the
// caller's closed order lists before POST, without fetching another scope.
export function forgetInactiveOrderLists(client: QueryClient, scope: string) {
  client.removeQueries({ queryKey: ['pos-today-orders', scope], type: 'inactive' });
}

// These are local records. The order total is the original sale, even after a refund.
export function registeredRefund(order: PosOrderSummary) {
  if (order.paymentStatus === 'refunded') return '本機已登記全額退款';
  if (order.paymentStatus === 'partially_refunded') return '本機已登記部分退款';
  if (order.status === 'refunded') return '本機已登記退款';
  return null;
}

export function settlementReminder(method: string) {
  return method === 'CASH'
    ? '本機只登記退款。請另行核對實際退現。若為混合付款，請逐筆核對，外部退款狀態未確認。'
    : '本機只登記退款。外部退款狀態未確認，請先核對原付款管道，避免重複退款。';
}
