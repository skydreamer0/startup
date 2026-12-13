import { AppError } from '../../lib/errors';
import { effectivePermissions } from '../../platform/access/capabilities';
import { requireRequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import type { CommandScope, CommandTransaction } from '../../platform/commands/unit-of-work';
import { requireDispositionOffice } from './disposition-policy';
import { verifiedApproval, verifiedDelivery } from './receipt-command-proof';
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

async function authorizeLookup(tx: CommandTransaction, scope: CommandScope, action: StockAction, released = false) {
  // One live role projection per snapshot, narrowed by the request ceiling.
  const grants = await effectivePermissions(tx, scope, 'read:products');
  if (permissions[action].some(permission => !grants.includes(permission)) ||
      (released && !grants.includes('release:product_batches'))) throw new AppError(403, 'Permission denied');
  if (action === 'return-releases' && !releasePolicyEnabled()) {
    throw new AppError(403, '退回品再放行政策尚未啟用', 'RETURN_RELEASE_POLICY_REQUIRED');
  }
  if (action === 'return-dispositions') await requireDispositionOffice(tx, scope);
  return grants;
}

export async function getStockCommand(commandId: string, action: StockAction) {
  const scope = requireRequestScope();
  const { actorId, tenantId, storeId } = scope;
  const unknown = { success: true, data: { commandId, action, status: 'UNKNOWN' } } as const;
  // Unlike a fixed-grant lookup, the approval's original release quantity and
  // the disposition policy must be checked in the same snapshot as the receipt.
  let released = false;
  const receipt = await withScopedTransaction(scope, async tx => {
    const grants = await authorizeLookup(tx, scope, action);
    const row = await tx.checkoutCommand.findFirst({
      where: { tenantId, storeId, actorId, commandId, kind: stockKinds[action], orderId: null,
        status: 'SUCCEEDED', payloadVersion: 2, resultVersion: 2 },
      select: { payloadHash: true, expectedRevision: true, result: true },
    });
    if (!row) return unknown;

    let result: unknown = row.result;
    const saved = { commandId, payloadHash: row.payloadHash };
    if (action === 'receipt-approvals') {
      const original = await verifiedApproval(tx, scope, result, row.expectedRevision, saved);
      if (!original) return unknown;
      released = original.released > 0;
      if (released && !grants.includes('release:product_batches')) throw new AppError(403, 'Permission denied');
    }
    if (action === 'deliveries' && !await verifiedDelivery(tx, scope, result, row.expectedRevision, saved)) return unknown;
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
  // A role, membership or return policy can change while the historical
  // snapshot is being read. Never use that snapshot to authorize disclosure.
  if (receipt.data.status === 'SUCCEEDED') {
    await withScopedTransaction(scope, tx => authorizeLookup(tx, scope, action, released), 'RepeatableRead');
  }
  return receipt;
}
