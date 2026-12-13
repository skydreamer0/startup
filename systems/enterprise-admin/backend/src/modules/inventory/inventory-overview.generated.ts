// Generated from packages/contracts/src/v2/inventory-overview.ts.
// Canonical wire response for the store workbench. Do not coerce null to zero.
import { z } from 'zod';
export const inventoryRisk = z.enum(['all','reorder','sellable-zero','book-zero','near-expiry','expired','restricted','review']);
export type InventoryRisk = z.infer<typeof inventoryRisk>;
// Express parses repeat query keys as arrays. Never keep just the last value.
const positivePage = (maximum: number, fallback: number) => z.string()
  .regex(/^[1-9]\d*(?![\s\S])/).transform(Number).pipe(z.int().min(1).max(maximum))
  .optional().transform(n => n ?? fallback);
export const overviewQuery = z.strictObject({
  q: z.string().trim().max(120).optional(), categoryId: z.uuid().optional(),
  risk: inventoryRisk.default('all'), page: positivePage(1_000_000, 1), limit: positivePage(100, 25),
});
export type OverviewFilter = z.infer<typeof overviewQuery>;

const count=z.number().int().nonnegative();
const amount=z.number().int().nullable();
const state=z.enum(['zero','nonzero','unknown']);
const id=z.string().min(1);
export const inventoryOverviewItem=z.object({
  id,sku:id,name:id,categoryId:id.nullable(),categoryName:z.string().nullable(),strength:z.string().nullable(),
  stockUnitLabel:z.string().nullable(),bookQuantity:amount,sellableQuantity:amount,quarantineQuantity:amount,
  blockedQuantity:amount,reservedQuantity:amount,expiredQuantity:amount,nearExpiryQuantity:amount,safetyStock:amount,
  nextExpiryDate:z.iso.date().nullable(),bookStockoutState:state,sellableStockoutState:state,
  dataQuality:z.enum(['confirmed','incomplete','mismatch']),reasonCodes:z.array(z.string()),
  // Diagnostic observations are strings so that even anomalous totals remain exact.
  // Do not present either observation as the confirmed local book or saleable amount.
  sourceObservations:z.object({storedBalanceQuantity:z.string().nullable(),physicalBatchProjection:z.string().nullable()}).optional(),
  locations:z.array(z.object({id,code:id,name:id})).max(3),locationCount:count,
});
export const inventoryOverviewData=z.object({
  schemaVersion:z.literal(2).optional(),observedAt:z.iso.datetime(),storeId:id,total:count,page:count.min(1),limit:count.min(1).max(100),
  summary:z.object({matchedProducts:count,reorder:count.nullable(),sellableZero:count,bookZero:count,
    nearExpiry:count,expired:count,restricted:count,review:count}),
  items:z.array(inventoryOverviewItem),categories:z.array(z.object({id,name:id})),
});
export const inventoryOverviewResponse=z.object({success:z.literal(true),data:inventoryOverviewData});
export type InventoryOverview=z.infer<typeof inventoryOverviewData>;
export type InventoryOverviewItem=z.infer<typeof inventoryOverviewItem>;

// An older response has no explicit version. A caller cannot reinterpret a
// different version, an impossible stock state or a different page as this one.
export function readInventoryOverview(payload: unknown, expected: Pick<OverviewFilter, 'page' | 'limit'> & { storeId?: string }) {
  const parsed = inventoryOverviewResponse.safeParse(payload);
  if (parsed.success) {
    const { data } = parsed.data;
    const samePage = data.page === expected.page && data.limit === expected.limit
      && (expected.storeId === undefined || data.storeId === expected.storeId);
    const unique = <T extends { id: string }>(rows: T[]) => new Set(rows.map(r => r.id)).size === rows.length;
    const valid = data.items.every(row => {
      const sellable = row.sellableQuantity;
      const state = sellable === null ? 'unknown' : sellable === 0 ? 'zero' : 'nonzero';
      return (sellable === null || sellable >= 0) && row.sellableStockoutState === state
        && row.locations.length <= row.locationCount && unique(row.locations);
    });
    // Summary counts describe the server-side search, not the filtered page.
    if (samePage && valid && data.items.length <= data.limit && data.items.length <= data.total
        && unique(data.items) && unique(data.categories)) return data;
  }
  throw new Error('門市庫存回應不完整。');
}
