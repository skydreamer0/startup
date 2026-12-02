// Generated from packages/contracts/src/v1/stock-reconciliation.ts.
import { z } from 'zod';

export const reconciliationPageLimit = 50;
export const reconciliationMaxPage = 1_000_000;
export const pageParameter = z.string().regex(/^(?:[1-9][0-9]{0,5}|1000000)(?![\s\S])/).default('1');
export const differenceParameter = z.enum(['true', 'false']).default('false');

const integer = z.int();
const count = integer.nonnegative();
const row = z.object({
    id: z.string(), sku: z.string(), name: z.string(), stockUnitLabel: z.string().nullable(),
    stockQuantity: integer, physicalBatchQuantity: integer, difference: integer,
    batchCount: count, releasedQuantity: integer, quarantineQuantity: integer,
    blockedQuantity: integer, expiredQuantity: integer, eligibleReleasedQuantity: count,
    negativeBatchCount: count, untracedReceiptCount: count,
    reservedQuantity: z.null(), availableQuantity: z.null(), historyComplete: z.null(),
});

// Both ends project the public fields. An older client can read additive v1
// responses without forwarding unrecognized product or accounting fields.
export const reconciliationResponse = z.object({
    success: z.literal(true),
    data: z.object({
        page: z.int().positive().max(reconciliationMaxPage), limit: z.literal(reconciliationPageLimit),
        total: count, observedAt: z.iso.datetime({ precision: 3 }), expiryCutoff: z.iso.datetime({ precision: 3 }),
        data: z.array(row).max(reconciliationPageLimit),
    }),
});

export type StockReconciliationRow = z.infer<typeof row>;
export type StockReconciliationPage = z.infer<typeof reconciliationResponse>['data'];
