import type { Prisma } from '@prisma/client';
import { parseCommandId } from '../../kernel/common/command-metadata.generated';
import type { RequestScope } from '../access/request-context';
import { scopedCommandIdentity } from '../commands/unit-of-work';
import { matchesReceiptPosting } from '../events/receipt-posting-fact';

// receipt.posted.v1 has always identified one immutable delivery, not the
// latest revision of a purchase line. Its source command uses v2 metadata.
// Return a decision only. No original, order, price or actor data leaves here.
export async function verifiedReceiptCommand(tx: Prisma.TransactionClient, scope: RequestScope,
  eventId: string, commandId: string): Promise<boolean> {
  type Source = {
    actorId: string; approvalId: string; payloadHash: string;
    delivery: Parameters<typeof matchesReceiptPosting>[3];
  };
  const [source] = await tx.$queryRaw<Source[]>`
    SELECT c.actor_id AS "actorId", d.approval_id AS "approvalId", c.payload_hash AS "payloadHash", c.result AS delivery
    FROM receipt_posted_events e
    JOIN receipt_deliveries d ON (d.tenant_id,d.store_id,d.id)=(e.tenant_id,e.store_id,e.event_id)
    JOIN receipt_approvals p ON (p.tenant_id,p.store_id,p.id,p.purchase_line_id,p.stock_location_id)
      =(d.tenant_id,d.store_id,d.approval_id,d.purchase_line_id,d.stock_location_id)
    JOIN checkout_commands c ON (c.tenant_id,c.store_id,c.command_id)=(e.tenant_id,e.store_id,e.command_id)
      AND c.kind='RECEIPT_DELIVERY' AND c.status='SUCCEEDED' AND c.completed_at IS NOT NULL
      AND c.payload_version=2 AND c.result_version=2 AND c.expected_revision=0 AND c.order_id IS NULL
      AND nullif(btrim(c.actor_id),'') IS NOT NULL
      AND c.result=jsonb_build_object('id',d.id,'approvalId',d.approval_id,'purchaseLineId',d.purchase_line_id,
        'movementId',d.movement_id,'revision',p.line_revision::bigint+1)
    WHERE e.tenant_id=${scope.tenantId} AND e.store_id=${scope.storeId}
      AND e.event_id=${eventId} AND e.command_id=${commandId}
    FOR SHARE OF c`;
  if (!source) return false;
  try {
    parseCommandId(eventId);
    parseCommandId(commandId);
    parseCommandId(source.approvalId);
  } catch { return false; }
  // Membership of the historical author can change. It is the current
  // consumer whose live grant the enclosing worker transaction must verify.
  const identity = scopedCommandIdentity({
    scope: { ...scope, actorId: source.actorId }, kind: 'RECEIPT_DELIVERY', commandId,
    payloadVersion: 2, resultVersion: 2, expectedRevision: 0, payload: { approvalId: source.approvalId },
  });
  if (source.payloadHash !== identity.payloadHash) return false;

  // READ COMMITTED needs a fresh statement after the command lock. Use
  // the original operator for the movement check, never the current worker.
  return matchesReceiptPosting(tx, { ...scope, actorId: source.actorId }, commandId, source.delivery);
}
