import { z } from 'zod';
import { checkoutSchema, packageLine, packageCheckoutSchema as packageCommand } from './checkout-command.generated';
export { checkoutSchema, checkoutCommandQuerySchema, refundOrderSchema } from './checkout-command.generated';

export { posProductsSchema, customerLookupSchema, customerRecommendationsSchema,
  createPosCustomerSchema, type CreatePosCustomerDto } from '../../kernel/v1/till.generated';

export const packageCheckoutSchema = {
  body: packageCommand.body,
  query: packageCommand.query,
};
type BaseSale = z.infer<typeof checkoutSchema.body>;
export type CheckoutDto = Omit<BaseSale,'payloadVersion'|'cartItems'> & {
  payloadVersion?: 1 | 2;
  cartItems: z.infer<typeof packageLine>[];
};
