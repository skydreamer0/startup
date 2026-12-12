// Generated from packages/contracts/src/v2/replenishment-preview.ts.
import { z } from 'zod';

// The local target and quantities never cross the descriptor boundary.
export const replenishmentPreviewResponse = z.strictObject({
  success: z.literal(true),
  data: z.strictObject({
    id: z.literal('replenishment-preview'),
    slot: z.literal('inventory.workbench'),
    version: z.literal(1),
    storeId: z.string().min(1),
    config: z.strictObject({}).nullable(),
  }),
});
