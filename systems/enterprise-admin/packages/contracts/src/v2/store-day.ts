import { z } from 'zod';

export const storeDayLedger = z.object({
  version: z.literal(2),
  date: z.string(),
  storeId: z.string(),
  paid: z.string(),
  refunded: z.string(),
  netCash: z.string().nullable(),
  unresolved: z.number(),
  fingerprint: z.string(),
  closedId: z.string().nullable(),
  closedAt: z.string().nullable(),
  changedAfterClose: z.boolean(),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
  events: z.array(
    z.object({
      kind: z.enum(['PAYMENT', 'REFUND', 'UNRECONCILED_ORDER']),
      id: z.string(),
      orderId: z.string(),
      orderNumber: z.string().nullable(),
      method: z.string().nullable(),
      amount: z.string().nullable(),
      occurredAt: z.string(),
    }),
  ),
});
