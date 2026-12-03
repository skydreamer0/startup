import type { Prisma } from '@prisma/client';

// A new checkout persists its response for later v1 recovery. Keep that wire
// shape independent of additive columns on the underlying PostgreSQL rows.
export const v1OrderReceiptSelect = {
  id: true,
  tenantId: true,
  customerId: true,
  status: true,
  totalAmount: true,
  paymentStatus: true,
  shippingAddress: true,
  orderNumber: true,
  businessDate: true,
  orderType: true,
  paymentMethod: true,
  shiftId: true,
  discountAmount: true,
  discountNote: true,
  salesStaffId: true,
  createdAt: true,
  updatedAt: true,
  items: { select: {
    id: true, orderId: true, productId: true, quantity: true,
    unitPrice: true, discountRate: true, finalUnitPrice: true,
  } },
} satisfies Prisma.OrderSelect;

export const v1PaymentReceiptSelect = {
  id: true, orderId: true, tenantId: true, method: true, amount: true,
} satisfies Prisma.OrderPaymentSelect;
