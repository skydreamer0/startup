// Canonical wire response for the store workbench. Do not coerce null to zero.
import { z } from 'zod';
export const inventoryRisk = z.enum(['all','reorder','sellable-zero','book-zero','near-expiry','expired','restricted','review']);
export type InventoryRisk = z.infer<typeof inventoryRisk>;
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
  observedAt:z.iso.datetime(),storeId:id,total:count,page:count.min(1),limit:count.min(1).max(100),
  summary:z.object({matchedProducts:count,reorder:count.nullable(),sellableZero:count,bookZero:count,
    nearExpiry:count,expired:count,restricted:count,review:count}),
  items:z.array(inventoryOverviewItem),categories:z.array(z.object({id,name:id})),
});
export const inventoryOverviewResponse=z.object({success:z.literal(true),data:inventoryOverviewData});
export type InventoryOverview=z.infer<typeof inventoryOverviewData>;
export type InventoryOverviewItem=z.infer<typeof inventoryOverviewItem>;
