// Generated from packages/contracts/src/v2/near-expiry-assistant.ts.
import { z } from 'zod';

// A descriptor can select only this compiled slot, never a URL or runnable code.
export const expiryAssistantResponse = z.strictObject({
  success: z.literal(true),
  data: z.strictObject({
    id: z.literal('near-expiry-assistant'),
    slot: z.literal('inventory.workbench'),
    version: z.literal(1),
    storeId: z.string().min(1),
    config: z.strictObject({ previewLimit: z.number().int().min(1).max(25) }).nullable(),
  }),
});
