import type { Prisma } from '@prisma/client';
import type { z } from 'zod';
import { AppError } from '../../lib/errors';
import {
  scopedCommandIdentity, type CommandResultAssertion, type CommandScope, type CommandTransaction,
} from '../../platform/commands/unit-of-work';
import { matchesReceiptPosting } from '../../platform/events/receipt-posting-fact';
import { stockKinds, stockRequests, stockResults } from './operations.contract.generated';

type Approval = z.infer<typeof stockRequests['receipt-approvals']>;
type Delivery = z.infer<typeof stockRequests.deliveries>;
type StoredInput = { commandId: string; payloadHash: string };
const originalFields = {
  batchNumber: true, expiryDate: true, unitCost: true, sourceRevision: true,
  delivered: true, released: true, quarantined: true, pending: true, rejected: true,
  packageRevisionId: true, packageCount: true,
} as const;
type Original = Prisma.ReceiptApprovalGetPayload<{ select: typeof originalFields }>;

function unknown() {
  return new AppError(503, '請保留原命令並查回收據', 'COMMAND_UNKNOWN');
}

// Approval rows have no command ID. Two commands may legitimately approve
// the same input twice, but they cannot both own the same approval ID.
// The same ambiguity applies to pre-outbox, entirely rejected deliveries.
async function uniqueClaim(tx: CommandTransaction, scope: CommandScope, kind: string, commandId: string, id: string) {
  const duplicate = await tx.checkoutCommand.findFirst({
    where: { tenantId: scope.tenantId, storeId: scope.storeId, actorId: scope.actorId, kind,
      commandId: { not: commandId }, status: 'SUCCEEDED', payloadVersion: 2, resultVersion: 2,
      result: { path: ['id'], equals: id } },
    select: { id: true },
  });
  return duplicate === null;
}

// The original command included the submitted decimal and UTC strings. The
// immutable approval has numeric(12,4) and millisecond precision. Only try
// lossless spellings up to those precisions. Never round an unknown receipt
// into a match. A higher-precision legacy timestamp needs the original POST.
function matchesApprovalHash(scope: CommandScope, saved: StoredInput, purchaseLineId: string,
  lineRevision: number, original: Original) {
  const { unitCost, expiryDate, packageRevisionId, packageCount, ...facts } = original;
  if (!Number.isFinite(expiryDate.getTime()) || !unitCost.isFinite() || !unitCost.gt(0)) return false;
  const payload = { ...facts, purchaseLineId, lineRevision,
    ...(packageRevisionId !== null && { packageRevisionId }),
    ...(packageCount !== null && { packageCount }) };
  const iso = expiryDate.toISOString();
  const timestamps = [iso];
  let shorter = iso.slice(0, -1);
  while (shorter.includes('.') && shorter.endsWith('0')) {
    shorter = shorter.slice(0, -1).replace(/\.$/, '');
    timestamps.push(shorter + 'Z');
  }
  if (shorter.endsWith(':00')) timestamps.push(shorter.slice(0, -3) + 'Z');

  for (const expiry of timestamps) {
    for (let places = unitCost.decimalPlaces(); places <= 4; places++) {
      const identity = scopedCommandIdentity({
        scope, commandId: saved.commandId, kind: stockKinds['receipt-approvals'],
        payloadVersion: 2, resultVersion: 2, expectedRevision: lineRevision,
        payload: { ...payload, expiryDate: expiry, unitCost: unitCost.toFixed(places) },
      });
      if (identity.payloadHash === saved.payloadHash) return true;
    }
  }
  return false;
}

// The UoW has already matched the full original POST hash on replay. Compare
// all persisted input fields without reading today's product, price or pack.
function matchesApprovalInput(input: Approval, original: Original) {
  return input.batchNumber === original.batchNumber && input.sourceRevision === original.sourceRevision &&
    input.delivered === original.delivered && input.released === original.released &&
    input.quarantined === original.quarantined && input.pending === original.pending && input.rejected === original.rejected &&
    (input.packageRevisionId ?? null) === original.packageRevisionId && (input.packageCount ?? null) === original.packageCount &&
    original.unitCost.equals(input.unitCost) && original.expiryDate.getTime() === Date.parse(input.expiryDate);
}

export async function verifiedApproval(tx: CommandTransaction, scope: CommandScope,
  result: unknown, expectedRevision: number | null, evidence: StoredInput | Approval) {
  const parsed = stockResults['receipt-approvals'].safeParse(result);
  if (!parsed.success || expectedRevision !== parsed.data.lineRevision) return null;
  const { id, purchaseLineId, lineRevision } = parsed.data;
  if ('purchaseLineId' in evidence && evidence.purchaseLineId !== purchaseLineId) return null;
  const original = await tx.receiptApproval.findFirst({
    where: { tenantId: scope.tenantId, storeId: scope.storeId, id, purchaseLineId, lineRevision, approvedBy: scope.actorId },
    select: originalFields,
  });
  if (!original) return null;
  const matches = 'payloadHash' in evidence
    ? matchesApprovalHash(scope, evidence, purchaseLineId, lineRevision, original)
    : matchesApprovalInput(evidence, original);
  if (!matches || !await uniqueClaim(tx, scope, stockKinds['receipt-approvals'], evidence.commandId, id)) return null;
  return { released: original.released };
}

export async function verifiedDelivery(tx: CommandTransaction, scope: CommandScope,
  result: unknown, expectedRevision: number | null, evidence: StoredInput | Delivery) {
  const parsed = stockResults.deliveries.safeParse(result);
  if (!parsed.success || expectedRevision !== 0) return false;
  const { approvalId } = parsed.data;
  if ('payloadHash' in evidence) {
    const identity = scopedCommandIdentity({ scope, kind: stockKinds.deliveries, commandId: evidence.commandId,
      payloadVersion: 2, resultVersion: 2, expectedRevision: 0, payload: { approvalId } });
    if (identity.payloadHash !== evidence.payloadHash) return false;
  } else if (evidence.approvalId !== approvalId) return false;
  if (parsed.data.movementId === null &&
      !await uniqueClaim(tx, scope, stockKinds.deliveries, evidence.commandId, parsed.data.id)) return false;
  return matchesReceiptPosting(tx, scope, evidence.commandId, parsed.data);
}

export function assertApprovalReceipt(input: Approval): CommandResultAssertion {
  return async (tx, scope, result, orderId) => {
    if (orderId !== null || !await verifiedApproval(tx, scope, result, input.lineRevision, input)) throw unknown();
  };
}

export function assertDeliveryReceipt(input: Delivery): CommandResultAssertion {
  return async (tx, scope, result, orderId) => {
    if (orderId !== null || !await verifiedDelivery(tx, scope, result, 0, input)) throw unknown();
  };
}
