import { createHash } from 'node:crypto';
import type { CheckoutDto } from './pos.schema';

// An explicit allowlist keeps credentials and transport metadata out of the hash.
// Line/payment order is significant; defaults match HTTP validation and direct calls.
export function checkoutPayloadHash(dto: CheckoutDto): string {
  const businessPayload = {
    version: dto.payloadVersion ?? 1,
    ...(dto.payloadVersion === 3 ? { reservationId: dto.reservationId?.toLowerCase(),
      expectedRevision: dto.expectedRevision, expectedAmount: dto.expectedAmount } : {}),
    shiftId: dto.shiftId.toLowerCase(),
    customerId: dto.customerId?.toLowerCase() ?? null,
    salesStaffId: dto.salesStaffId?.toLowerCase() ?? null,
    cartItems: dto.cartItems.map((item) => ({
      productId: item.productId.toLowerCase(), quantity: item.quantity, discountRate: item.discountRate ?? 0,
      ...(dto.payloadVersion === 2 ? {packageRevisionId:item.packageRevisionId?.toLowerCase() ?? null, packageCount:item.packageCount ?? null} : {}),
    })),
    paymentMethod: dto.paymentMethod,
    payments: dto.payments?.length ? dto.payments.map(({ method, amount }) => ({ method, amount })) : [],
    orderDiscountAmount: dto.orderDiscountAmount ?? 0,
    orderDiscountNote: dto.orderDiscountNote ?? '',
  };
  return createHash('sha256').update(JSON.stringify(businessPayload)).digest('hex');
}
