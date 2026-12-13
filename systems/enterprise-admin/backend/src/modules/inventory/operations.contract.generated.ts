// Generated from packages/contracts/src/v2/stock-operations.ts.
import { z } from 'zod';

// These are the existing v1 HTTP bodies. The stored command identity, payload and
// receipt versions are v2. Do not add a version, scope or role to a POST body.
export const stockActions = [
  'purchase-lines', 'receipt-approvals', 'deliveries', 'returns', 'return-releases', 'return-dispositions',
] as const;
export type StockAction = typeof stockActions[number];
export const stockKinds = {
  'purchase-lines': 'PURCHASE_LINE',
  'receipt-approvals': 'RECEIPT_APPROVAL',
  deliveries: 'RECEIPT_DELIVERY',
  returns: 'PHYSICAL_RETURN',
  'return-releases': 'RETURN_RELEASE',
  'return-dispositions': 'RETURN_DISPOSITION',
} as const satisfies Record<StockAction, string>;

const uuid = z.uuid().toLowerCase();
const count = z.number().int().min(0).max(2_147_483_647);
const positive = count.min(1);
const reason = z.string().trim().min(1).max(1000);
const outcome = z.enum(['TO_SUPPLIER', 'SCRAPPED', 'OTHER_REMOVAL']);
const command = { commandId: uuid };

const purchaseLineFields = z.strictObject({
  productId: uuid, stockLocationId: uuid, orderedQuantity: positive, supplierId: uuid.optional(),
});
const receiptApprovalFields = z.strictObject({
  purchaseLineId: uuid, lineRevision: positive,
  batchNumber: z.string().trim().min(1).max(128), expiryDate: z.iso.datetime(), sourceRevision: z.string().trim().min(1).max(128),
  unitCost: z.string().regex(/^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?$/).refine(s => /[1-9]/.test(s)),
  delivered: positive, released: count, quarantined: count, pending: count, rejected: count,
  // Preserve the transactional 409 for incomplete or inconsistent package pairs.
  packageRevisionId: uuid.optional(), packageCount: positive.optional(),
}).refine(d => d.delivered === d.released + d.quarantined + d.pending + d.rejected,
  '實到量須等於驗收可售、隔離、待驗和拒收合計');
const deliveryFields = z.strictObject({ approvalId: uuid });
const physicalReturnFields = z.strictObject({
  allocationId: uuid, stockLocationId: uuid, observedBatchId: uuid.nullable(), quantity: positive, reason,
});
const returnReleaseFields = z.strictObject({ returnId: uuid, quantity: positive, reason });
const returnDisposalFields = z.strictObject({
  returnId: uuid, quantity: positive, reason, evidenceRef: z.string().trim().min(1).max(120),
  outcome, supplierId: uuid.optional(),
}).refine(v => (v.outcome === 'TO_SUPPLIER') === !!v.supplierId, '退供應商時須選擇同店供應商');

export const stockFields = {
  'purchase-lines': purchaseLineFields, 'receipt-approvals': receiptApprovalFields, deliveries: deliveryFields,
  returns: physicalReturnFields, 'return-releases': returnReleaseFields, 'return-dispositions': returnDisposalFields,
} as const satisfies Record<StockAction, z.ZodType>;
export const purchaseLine = purchaseLineFields.safeExtend(command);
export const receiptApproval = receiptApprovalFields.safeExtend(command);
export const delivery = deliveryFields.safeExtend(command);
export const physicalReturn = physicalReturnFields.safeExtend(command);
export const returnRelease = returnReleaseFields.safeExtend(command);
export const returnDisposal = returnDisposalFields.safeExtend(command);
export const stockRequests = {
  'purchase-lines': purchaseLine, 'receipt-approvals': receiptApproval, deliveries: delivery,
  returns: physicalReturn, 'return-releases': returnRelease, 'return-dispositions': returnDisposal,
} as const satisfies Record<StockAction, z.ZodType>;

// The stored result has no commandId. Keep historical disposition results
// without id readable, but an explicit id must always identify the movement.
const receiptId = z.uuid();
const lineResult = z.strictObject({ id: receiptId, revision: positive });
const approvalResult = z.strictObject({ id: receiptId, purchaseLineId: receiptId, lineRevision: positive });
const deliveryResult = z.strictObject({
  id: receiptId, purchaseLineId: receiptId, approvalId: receiptId, movementId: receiptId.nullable(), revision: positive,
});
const returnResult = z.strictObject({ id: receiptId, movementId: receiptId });
const releaseResult = returnResult.extend({ returnId: receiptId });
const dispositionFields = { returnId: receiptId, movementId: receiptId, quantity: positive, outcome, remaining: count };
const dispositionResult = z.strictObject({
  ...dispositionFields, id: receiptId.optional(), supplierId: receiptId.nullable(), evidenceRef: z.string().min(1).max(120),
}).refine(d => (d.id === undefined || d.id === d.movementId) && (d.outcome === 'TO_SUPPLIER') === !!d.supplierId);
export const stockResults = {
  'purchase-lines': lineResult, 'receipt-approvals': approvalResult, deliveries: deliveryResult,
  returns: returnResult, 'return-releases': releaseResult, 'return-dispositions': dispositionResult,
} as const satisfies Record<StockAction, z.ZodType>;

const commandId = { commandId: receiptId };
function envelope<S extends z.ZodType>(data: S) {
  return z.strictObject({ success: z.literal(true), data });
}
export const stockResponses = {
  'purchase-lines': envelope(lineResult.extend(commandId)),
  'receipt-approvals': envelope(approvalResult.extend(commandId)),
  deliveries: envelope(deliveryResult.extend(commandId)),
  returns: envelope(returnResult.extend(commandId)),
  'return-releases': envelope(releaseResult.extend(commandId)),
  'return-dispositions': envelope(dispositionResult.safeExtend(commandId)),
} as const satisfies Record<StockAction, z.ZodType>;

// A read never accepts identity, permissions, a release hint or any POST data.
// Nothing in UNKNOWN establishes that a previous write was rolled back.
export const stockCommandParams = z.strictObject(command);
export const stockCommandQuery = z.strictObject({ action: z.enum(stockActions) });
const unknown = z.strictObject({ ...commandId, action: z.enum(stockActions), status: z.literal('UNKNOWN') });
function success<A extends StockAction, S extends z.ZodType>(action: A, result: S) {
  return z.strictObject({
    ...commandId, action: z.literal(action), status: z.literal('SUCCEEDED'),
    payloadVersion: z.literal(2), resultVersion: z.literal(2),
    expectedRevision: action === 'receipt-approvals' ? positive : z.literal(0),
    payloadHash: z.string().regex(/^[0-9a-f]{64}(?![\s\S])/), result,
  });
}
// The legacy POST receipt contains supplier/evidence fields. A lookup exposes
// neither, even for the original actor. Its hash still binds the entire intent.
const publicDisposition = z.strictObject({ ...dispositionFields, id: receiptId }).refine(d => d.id === d.movementId);
export const stockCommandResponse = envelope(z.union([
  unknown,
  success('purchase-lines', lineResult),
  success('receipt-approvals', approvalResult).refine(d => d.expectedRevision === d.result.lineRevision),
  success('deliveries', deliveryResult),
  success('returns', returnResult),
  success('return-releases', releaseResult),
  success('return-dispositions', publicDisposition),
]));
export type StockCommandRead = z.infer<typeof stockCommandResponse>['data'];
export const stockFailure = z.object({
  // When present, the client validates command through the existing CommandErrorV2 parser.
  success: z.literal(false), error: z.object({ code: z.string(), message: z.string(), command: z.unknown().optional() }),
});
