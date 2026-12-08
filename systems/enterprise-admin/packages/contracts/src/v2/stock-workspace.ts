import { z } from 'zod';
const id = z.string().min(1);
const qty = z.number().int().nonnegative();
export const stockWorkspace = z.object({
  scope: z.object({ tenantId: id, storeId: id, actorId: id }),
  locations: z.array(z.object({ id, name: z.string() })),
  purchaseLines: z.array(
    z.object({
      id,
      productId: id,
      stockLocationId: id,
      orderedQuantity: qty,
      deliveredQuantity: qty,
      revision: qty,
    }),
  ),
  approvals: z.array(
    z.object({ id, purchaseLineId: id, batchNumber: id, sourceRevision: id.optional(), delivered: qty, posted: z.boolean() }),
  ),
  balances: z.array(
    z.object({
      productId: id,
      batchId: id.nullable(),
      batchNumber: z.string().nullable(),
      stockLocationId: id.nullable(),
      disposition: id,
      quantity: qty,
      reserved: qty,
    }),
  ),
  allocations: z.array(
    z.object({
      id,
      orderId: id,
      productId: id,
      batchId: id,
      batchNumber: id.nullable(),
      quantity: qty,
      returnedQuantity: qty,
    }),
  ),
  returns: z.array(
    z.object({
      id,
      allocationId: id,
      productId: id,
      batchId: id.nullable(),
      stockLocationId: id,
      quantity: qty,
      releasedQuantity: qty, disposedQuantity:qty.optional(),
    }),
  ),
  costLayers: z.array(
    z.object({
      id,
      productId: id,
      batchId: id,
      stockLocationId: id.nullable(),
      movementId: id,
      quantity: qty,
      unitCost: z.string().nullable().optional(),
    }),
  ),
  movements: z.array(
    z.object({
      id,
      sourceType: z.string().nullable(),
      sourceId: z.string().nullable(),
      quantity: z.number(),
      type: z.string(),
    }),
  ),
  policy: z.object({canDisposeReturn:z.boolean().optional(), canInspectRelease: z.boolean(), canReceive:z.boolean(), canApprove:z.boolean(), canRelease:z.boolean(), canSeeCost:z.boolean(), canSeeOrders:z.boolean() }),
});
export type StockWorkspace = z.infer<typeof stockWorkspace>;
