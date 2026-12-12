import type { Prisma } from '@prisma/client';
import { parseCommandId } from '../../kernel/common/command-metadata.generated';
import type { RequestScope } from '../access/request-context';
import { scopedCommandIdentity } from '../commands/unit-of-work';

// receipt.posted.v1 has always identified one immutable delivery, not the
// latest revision of a purchase line. Its source command uses v2 metadata.
// Return a decision only. No original, order, price or actor data leaves here.
export async function verifiedReceiptCommand(tx: Prisma.TransactionClient, scope: RequestScope,
  eventId: string, commandId: string): Promise<boolean> {
  const [source] = await tx.$queryRaw<{ actorId: string; approvalId: string; payloadHash: string }[]>`
    SELECT c.actor_id AS "actorId", d.approval_id AS "approvalId", c.payload_hash AS "payloadHash"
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

  // Use a fresh READ COMMITTED statement after waiting for the command lock.
  // A pointer proves neither absence on full rejection nor uniqueness on
  // acceptance. Check all receipt movements claiming this delivery, approval
  // or command. Scope by store, never by product or lot before checking them.
  const [posting] = await tx.$queryRaw<{ matches: boolean }[]>`
    SELECT true AS matches FROM receipt_deliveries d
    JOIN receipt_approvals p ON (p.tenant_id,p.store_id,p.id,p.purchase_line_id,p.stock_location_id)
      =(d.tenant_id,d.store_id,d.approval_id,d.purchase_line_id,d.stock_location_id)
    JOIN purchase_lines l ON (l.tenant_id,l.store_id,l.id,l.stock_location_id)
      =(d.tenant_id,d.store_id,d.purchase_line_id,d.stock_location_id)
    LEFT JOIN inventory_transactions m ON (m.tenant_id,m.store_id,m.id)=(d.tenant_id,d.store_id,d.movement_id)
    WHERE d.tenant_id=${scope.tenantId} AND d.store_id=${scope.storeId}
      AND d.id=${eventId} AND d.approval_id=${source.approvalId}
      AND NOT EXISTS (
        SELECT FROM inventory_transactions x
        WHERE (x.tenant_id,x.store_id)=(d.tenant_id,d.store_id) AND x.source_type='RECEIPT_DELIVERY'
          AND (x.source_id=d.id OR x.reference_id=d.id OR x.source_revision=p.id OR x.command_id=${commandId})
          AND x.id IS DISTINCT FROM d.movement_id
      )
      AND ((d.movement_id IS NULL AND p.delivered=p.rejected)
        OR (p.delivered>p.rejected AND m.type='IN' AND m.source_type='RECEIPT_DELIVERY'
          AND m.source_id=d.id AND m.reference_id=d.id AND m.source_revision=p.id
          AND m.command_id=${commandId} AND m.actor_id=${source.actorId} AND m.writer_generation=2
          AND m.product_id=l.product_id AND m.stock_location_id=d.stock_location_id AND m.batch_id IS NOT NULL
          -- Receipt lookup keys include the approved lot number. The lot's
          -- expiry, status and cost can be corrected independently later.
          AND EXISTS (SELECT FROM product_batches b
            WHERE (b.tenant_id,b.store_id,b.product_id,b.id,b.batch_number)
              =(d.tenant_id,d.store_id,m.product_id,m.batch_id,p.batch_number))
          AND m.reversal_of IS NULL AND m.quantity=p.delivered-p.rejected AND m.cost_price_at_receipt=p.unit_cost
          -- The writer records each nonzero portion exactly once, combining
          -- pending and quarantined units. Offset pairs cannot cancel here.
          AND (SELECT count(*)=(p.released>0)::int + (p.quarantined+p.pending>0)::int
              AND count(*) FILTER (WHERE s.disposition='RELEASED' AND s.delta=p.released)=(p.released>0)::int
              AND count(*) FILTER (WHERE s.disposition='QUARANTINE' AND s.delta=p.quarantined+p.pending)
                =(p.quarantined+p.pending>0)::int
              AND bool_and((s.product_id,s.batch_id,s.stock_location_id)
                IS NOT DISTINCT FROM (m.product_id,m.batch_id,m.stock_location_id))
            FROM stock_entries s WHERE (s.tenant_id,s.store_id,s.movement_id)=(m.tenant_id,m.store_id,m.id))
          -- This layer belongs to the movement, not the lot's latest price,
          -- current balance, stock status or other deliveries of the same lot.
          AND (SELECT count(*)=1 AND bool_and((k.product_id,k.batch_id,k.stock_location_id,k.quantity,k.unit_cost)
                IS NOT DISTINCT FROM (m.product_id,m.batch_id,m.stock_location_id,m.quantity,p.unit_cost))
            FROM receipt_cost_layers k WHERE (k.tenant_id,k.store_id,k.movement_id)=(m.tenant_id,m.store_id,m.id))))`;
  return posting?.matches === true;
}
