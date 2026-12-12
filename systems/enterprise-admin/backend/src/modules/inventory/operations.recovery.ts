import { AppError } from '../../lib/errors';
import { requireCapability } from '../../platform/access/capabilities';
import { requireRequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { requireDispositionOffice } from './disposition-policy';
import {
  stockCommandResponse, stockKinds, stockResponses, stockResults, type StockAction,
} from './operations.contract.generated';
import { releasePolicyEnabled } from './operations.service';

// The write may already be committed. Never turn an invalid saved receipt into
// a validation rejection, expose the raw JSON, or tell the caller to start over.
export function stockResponse(action: StockAction, body: Record<string, unknown>, data: unknown) {
  const parsed = stockResponses[action].safeParse({ success: true, data });
  if (parsed.success) {
    const result = parsed.data.data;
    if (result.commandId === body.commandId &&
        (!('lineRevision' in result) || (result.purchaseLineId === body.purchaseLineId && result.lineRevision === body.lineRevision)) &&
        (!('approvalId' in result) || result.approvalId === body.approvalId) &&
        (!('returnId' in result) || result.returnId === body.returnId) &&
        (!('outcome' in result) || (result.quantity === body.quantity && result.outcome === body.outcome &&
          result.evidenceRef === body.evidenceRef && result.supplierId === (body.supplierId ?? null)))) return parsed.data;
  }
  throw new AppError(503, '請保留原命令並查回收據', 'COMMAND_UNKNOWN');
}

const permissions = {
  'purchase-lines': ['create:products'],
  'receipt-approvals': ['update:products'],
  deliveries: ['create:products'],
  returns: ['create:products', 'read:orders'],
  'return-releases': ['update:products', 'release:product_batches'],
  'return-dispositions': ['update:products', 'read:orders'],
} as const satisfies Record<StockAction, readonly string[]>;

export function getStockCommand(commandId: string, action: StockAction) {
  const scope = requireRequestScope();
  const { actorId, tenantId, storeId } = scope;
  const unknown = { success: true, data: { commandId, action, status: 'UNKNOWN' } } as const;
  // Unlike a fixed-grant lookup, the approval's original release quantity and
  // the disposition policy must be checked in the same snapshot as the receipt.
  return withScopedTransaction(scope, async tx => {
    for (const permission of ['read:products', ...permissions[action]]) await requireCapability(tx, scope, permission);
    if (action === 'return-releases' && !releasePolicyEnabled()) {
      throw new AppError(403, '退回品再放行政策尚未啟用', 'RETURN_RELEASE_POLICY_REQUIRED');
    }
    if (action === 'return-dispositions') await requireDispositionOffice(tx, scope);
    const row = await tx.checkoutCommand.findFirst({
      where: { tenantId, storeId, actorId, commandId, kind: stockKinds[action], orderId: null,
        status: 'SUCCEEDED', payloadVersion: 2, resultVersion: 2 },
      select: { payloadHash: true, expectedRevision: true, result: true },
    });
    if (!row) return unknown;

    let result: unknown = row.result;
    if (action === 'receipt-approvals') {
      const approval = stockResults[action].safeParse(result);
      if (!approval.success || row.expectedRevision !== approval.data.lineRevision) return unknown;
      const { id, purchaseLineId, lineRevision } = approval.data;
      const original = await tx.receiptApproval.findFirst({
        where: { tenantId, storeId, id, purchaseLineId, lineRevision, approvedBy: actorId },
        select: { released: true },
      });
      if (!original) return unknown;
      if (original.released > 0) await requireCapability(tx, scope, 'release:product_batches');
    }
    if (action === 'return-dispositions') {
      const disposition = stockResults[action].safeParse(result);
      if (!disposition.success) return unknown;
      const { returnId, movementId, quantity, outcome, remaining } = disposition.data;
      result = { id: movementId, returnId, movementId, quantity, outcome, remaining };
    }
    const response = stockCommandResponse.safeParse({
      success: true, data: { commandId, action, status: 'SUCCEEDED', payloadVersion: 2, resultVersion: 2,
        expectedRevision: row.expectedRevision, payloadHash: row.payloadHash, result },
    });
    return response.success ? response.data : unknown;
  }, 'RepeatableRead');
}
