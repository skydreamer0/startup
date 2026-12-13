// Keep the cashier intent input and its generated contract independent of the
// database, environment and signing key. Physical stock delivery uses v3 instead.
import { z } from 'zod';
import { checkoutSchema, packageCheckoutSchema, type CheckoutDto } from './pos.schema';

export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const commandUuid = z.uuid().transform((value) => value.toLowerCase());
const observedAmount = z.string().regex(/^\d{1,12}(\.\d{1,4})?$/);
const identity = z.strictObject({
  commandId: commandUuid,
  shiftId: commandUuid,
  payloadHash: digest,
  payloadVersion: z.union([z.literal(1), z.literal(2)]),
});
const payloadSchema = z.union([packageCheckoutSchema.body, checkoutSchema.body]);
export const prepareIntentSchema = {
  body: identity.extend({
    draftWatermark: z.string().max(16384),
    distinctFrom: commandUuid.optional(),
    payload: payloadSchema,
    observedTotal: observedAmount.optional(),
  }),
};
export const reportIntentSchema = {
  body: identity
    .omit({ commandId: true })
    .extend({
      reason: z.enum(['UNKNOWN', 'CONFLICT']),
      payload: payloadSchema.optional(),
      observedTotal: observedAmount.optional(),
    }),
};
export type Identity = z.infer<typeof identity> & { payload?: CheckoutDto; observedTotal?: string };
export type Reservation = z.infer<typeof prepareIntentSchema.body>;

export const identifyIntentSchema = { body: z.strictObject({ originalCommandId: commandUuid }) };
export const resolveIntentSchema = {
  body: z.strictObject({
    decision: z.enum(['ORIGINAL_VERIFIED', 'NO_PAYMENT', 'PAYMENT_VERIFIED']),
    note: z.string().trim().min(1).max(300),
  }),
};
export const ackIntentSchema = { body: z.strictObject({ payloadHash: digest }) };
