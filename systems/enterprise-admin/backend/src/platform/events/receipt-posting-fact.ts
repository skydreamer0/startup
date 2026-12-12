import type { Prisma } from '@prisma/client';
import type { RequestScope } from '../access/request-context';

// Source: #307 8be06fbcad1e75fae2f5f5356a6fa3202679a8e2, platform/jobs/receipt-source.ts.
// The worker separately locks its command and requires its original outbox event.
// Both readers bind every stored result field here. A legacy interactive
// receipt can predate the outbox, but it cannot have contradictory owners.
// scope.actorId is the original delivery operator, not necessarily the approver.
export async function matchesReceiptPosting(tx: Prisma.TransactionClient, scope: RequestScope, commandId: string,
  delivery: { id: string; approvalId: string; purchaseLineId: string; movementId: string | null; revision: number }) {
  const [posting] = await tx.$queryRaw<{ matches: boolean }[]>`
    SELECT true AS matches FROM receipt_deliveries d
    JOIN receipt_approvals p ON (p.tenant_id,p.store_id,p.id,p.purchase_line_id,p.stock_location_id)
      =(d.tenant_id,d.store_id,d.approval_id,d.purchase_line_id,d.stock_location_id)
    JOIN purchase_lines l ON (l.tenant_id,l.store_id,l.id,l.stock_location_id)
      =(d.tenant_id,d.store_id,d.purchase_line_id,d.stock_location_id)
    LEFT JOIN inventory_transactions m ON (m.tenant_id,m.store_id,m.id)=(d.tenant_id,d.store_id,d.movement_id)
    WHERE d.tenant_id=${scope.tenantId} AND d.store_id=${scope.storeId}
      AND d.id=${delivery.id} AND d.approval_id=${delivery.approvalId}
      AND d.purchase_line_id=${delivery.purchaseLineId}
      AND d.movement_id IS NOT DISTINCT FROM ${delivery.movementId}::text
      AND p.line_revision::bigint+1=${delivery.revision}::bigint
      -- A fully rejected pre-outbox delivery has neither a movement
      -- nor an event to identify its original actor. A competing success
      -- in this store is ambiguous even when a different actor owns it.
      AND NOT EXISTS (
        SELECT FROM checkout_commands c WHERE (c.tenant_id,c.store_id)=(d.tenant_id,d.store_id)
          AND c.kind='RECEIPT_DELIVERY' AND c.status='SUCCEEDED'
          AND c.command_id<> ${commandId} AND c.result->>'id'=d.id
      )
      AND NOT EXISTS (
        SELECT FROM receipt_posted_events e WHERE (e.tenant_id,e.store_id)=(d.tenant_id,d.store_id)
          AND ((e.event_id=d.id AND e.command_id<>${commandId}) OR (e.command_id=${commandId} AND e.event_id<>d.id))
      )
      AND NOT EXISTS (
        SELECT FROM inventory_transactions x
        WHERE (x.tenant_id,x.store_id)=(d.tenant_id,d.store_id) AND x.source_type='RECEIPT_DELIVERY'
          AND (x.source_id=d.id OR x.reference_id=d.id OR x.source_revision=p.id OR x.command_id=${commandId})
          AND x.id IS DISTINCT FROM d.movement_id
      )
      AND ((d.movement_id IS NULL AND p.delivered=p.rejected)
        OR (p.delivered>p.rejected AND m.type='IN' AND m.source_type='RECEIPT_DELIVERY'
          AND m.source_id=d.id AND m.reference_id=d.id AND m.source_revision=p.id AND m.reason=p.source_revision
          AND m.command_id=${commandId} AND m.actor_id=${scope.actorId} AND m.writer_generation=2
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
