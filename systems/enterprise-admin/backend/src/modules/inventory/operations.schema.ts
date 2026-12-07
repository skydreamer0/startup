import { z } from 'zod';

const uuid = z.uuid().transform(id => id.toLowerCase());
const count = z.number().int().min(0).max(2_147_483_647);
const positive = count.min(1);
const reason = z.string().trim().min(1).max(1000);
const command = { commandId: uuid };
export const purchaseLine = z.strictObject({ ...command, productId: uuid, stockLocationId: uuid,
  orderedQuantity: positive, supplierId: uuid.optional() });
export const receiptApproval = z.strictObject({ ...command, purchaseLineId: uuid, lineRevision: positive,
  batchNumber: z.string().trim().min(1).max(128), expiryDate: z.iso.datetime(), sourceRevision: z.string().trim().min(1).max(128),
  unitCost: z.string().regex(/^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?$/).refine(s => /[1-9]/.test(s)),
  delivered: positive, released: count, quarantined: count, pending: count, rejected: count, packageRevisionId: uuid.optional(), packageCount: positive.optional(),
}).refine(d => d.delivered === d.released + d.quarantined + d.pending + d.rejected,
  '實到量須等於驗收可售、隔離、待驗和拒收合計');
export const delivery = z.strictObject({ ...command, approvalId: uuid });
export const physicalReturn = z.strictObject({ ...command, allocationId: uuid, stockLocationId: uuid,
  observedBatchId: uuid.nullable(), quantity: positive, reason });
export const returnRelease = z.strictObject({ ...command, returnId: uuid, quantity: positive, reason });
export const workspaceFilter = z.strictObject({ productId: uuid.optional(), orderId: uuid.optional() });

export const returnDisposal=z.strictObject({...command,returnId:uuid,quantity:positive,reason,evidenceRef:z.string().trim().min(1).max(120),
  outcome:z.enum(['TO_SUPPLIER','SCRAPPED','OTHER_REMOVAL']),supplierId:uuid.optional()})
  .refine(v=>(v.outcome==='TO_SUPPLIER')===!!v.supplierId,'退供應商時須選擇同店供應商');
