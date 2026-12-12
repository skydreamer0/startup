import type { CheckoutPayload } from '@pharmasaas/types';
import type { ReservedPayload } from './reservedCheckout';

// ADR-018 normalization version 1; shared backend/browser contract vectors
// guard this explicit business allowlist. Keep line/payment order significant.
export async function checkoutPayloadHash(dto: CheckoutPayload | ReservedPayload): Promise<string> {
  const amount = dto.payloadVersion === 3 ? dto.expectedAmount : '';
  const normalized = {
    version: dto.payloadVersion ?? 1,
    ...(dto.payloadVersion === 3 ? {
      reservationId: dto.reservationId.toLowerCase(), expectedRevision: dto.expectedRevision,
      expectedAmount: amount.includes('.') ? amount.replace(/0+$/, '').replace(/\.$/, '') : amount,
    } : {}),
    shiftId: dto.shiftId.toLowerCase(),
    customerId: dto.customerId?.toLowerCase() ?? null,
    salesStaffId: dto.payloadVersion === 3 ? null : dto.salesStaffId?.toLowerCase() ?? null,
    cartItems: dto.cartItems.map((item) => ({
      productId: item.productId.toLowerCase(), quantity: item.quantity, discountRate: item.discountRate ?? 0,
      ...(dto.payloadVersion === 2 ? { packageRevisionId: item.packageRevisionId?.toLowerCase() ?? null, packageCount: item.packageCount ?? null } : {}),
    })),
    paymentMethod: dto.paymentMethod,
    payments: dto.payloadVersion !== 3 && dto.payments?.length ? dto.payments.map(({ method, amount }) => ({ method, amount })) : [],
    orderDiscountAmount: dto.payloadVersion === 3 ? 0 : dto.orderDiscountAmount ?? 0,
    orderDiscountNote: dto.payloadVersion === 3 ? '' : dto.orderDiscountNote ?? '',
  };
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(normalized)));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
