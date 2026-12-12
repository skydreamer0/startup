import { z } from 'zod';

const uuid = z.uuid().transform(id => id.toLowerCase());
const units = z.int().positive().max(2_147_483_647);
const instant = z.iso.datetime({ precision: 3 });
const base = { commandId: uuid, reservationId: uuid, reason: z.string().trim().min(1).max(500) };
const change = { ...base, expectedRevision: units };

export const reservationCommand = z.discriminatedUnion('action', [
  z.strictObject({ ...base, action: z.literal('RESERVE'), customerId: uuid, productId: uuid,
    batchId: uuid, stockLocationId: uuid, quantity: units, expiresAt: instant }),
  z.strictObject({ ...change, action: z.literal('RENEW'), expiresAt: instant }),
  z.strictObject({ ...change, action: z.literal('RELEASE'), quantity: units }),
  z.strictObject({ ...change, action: z.literal('CANCEL') }),
  z.strictObject({ ...change, action: z.literal('EXPIRE') }),
  z.strictObject({ ...change, action: z.literal('ACK'), orderId: uuid }),
]);
export const reservationParams = z.strictObject({ reservationId: uuid });
export const reservationCommandParams = z.strictObject({ commandId: uuid });
export const reservationCommandQuery = z.strictObject({
  action: z.enum(['RESERVE', 'RENEW', 'RELEASE', 'CANCEL', 'EXPIRE', 'ACK']),
});
export const reservationHistory = z.strictObject({
  beforeRevision: z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(units).optional(),
});
export const reservationFilter = z.strictObject({
  productId: uuid.optional(), after: uuid.optional(),
  state: z.enum(['open', 'due', 'all']).default('open'),
});
export type ReservationFilter = z.infer<typeof reservationFilter>;
export type ReservationCommand = z.infer<typeof reservationCommand>;
