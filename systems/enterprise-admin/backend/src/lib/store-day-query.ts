import { Prisma } from '@prisma/client';

// Both readers bind o to the original order and refund.total to ALL of its
// monetary facts, even when the actual payout belongs to a later month.
export const inconsistentRefundStatus = Prisma.sql`
  (o.payment_status = 'partially_refunded' AND (refund.total IS NULL OR refund.total <= 0 OR refund.total >= o.total_amount)) OR
  (o.payment_status = 'refunded' AND refund.total IS DISTINCT FROM o.total_amount) OR
  (o.payment_status = 'paid' AND coalesce(refund.total,0) <> 0)`;

// The original sale business date and the date of the actual refund are independent.
// A legacy refunded flag has no timestamp or tender evidence. Keep that uncertainty visible.
export function ledgerQuery(tenantId: string, storeId: string, day: string | Prisma.Sql) {
  return Prisma.sql`
    WITH day_orders AS (
      SELECT o.id, o.order_number, o.total_amount, o.status, o.payment_status, o.business_date, o.created_at
      FROM orders o WHERE o.tenant_id = ${tenantId} AND o.store_id = ${storeId}
        AND (o.status = 'refunded' OR o.payment_status IN ('paid','partially_refunded','refunded') OR EXISTS (
          SELECT 1 FROM order_payments p WHERE p.order_id=o.id AND p.tenant_id=o.tenant_id AND p.store_id=o.store_id)) AND (
          o.business_date = ${day}::date OR (o.business_date IS NULL
            AND o.created_at >= (${day}::date::timestamp - interval '8 hours')
            AND o.created_at < (${day}::date::timestamp + interval '16 hours')))
    ), facts AS (
      SELECT 'PAYMENT'::text AS kind, p.id, o.id AS order_id, o.order_number, p.method, p.amount,
        o.created_at AS observed_at
      FROM day_orders o JOIN order_payments p ON p.order_id = o.id
        AND p.tenant_id = ${tenantId} AND p.store_id = ${storeId}
      UNION ALL
      SELECT 'REFUND', f.id, o.id, o.order_number, f.method, f.amount, f.occurred_at AT TIME ZONE 'UTC'
      FROM refund_facts f JOIN orders o ON o.id = f.order_id AND o.tenant_id = f.tenant_id AND o.store_id = f.store_id
      WHERE f.tenant_id = ${tenantId} AND f.store_id = ${storeId} AND f.business_date = ${day}::date
      UNION ALL
      SELECT 'UNRECONCILED_ORDER', o.id, o.id, o.order_number, NULL, NULL, o.created_at
      FROM day_orders o
      LEFT JOIN LATERAL (SELECT sum(f.amount) AS total FROM refund_facts f
        WHERE f.order_id=o.id AND f.store_id=${storeId} AND f.tenant_id=${tenantId}) refund ON true
      WHERE o.business_date IS NULL OR
        (SELECT sum(p.amount) FROM order_payments p WHERE p.order_id = o.id AND p.tenant_id = ${tenantId} AND p.store_id = ${storeId})
          IS DISTINCT FROM o.total_amount OR
        o.status = 'refunded' OR
        (${inconsistentRefundStatus})
    ), summary AS (
      SELECT coalesce(jsonb_agg(jsonb_build_object('kind',kind,'id',id,'orderId',order_id,
        'orderNumber',order_number,'method',method,'amount',trim_scale(amount)::text,
        'occurredAt',to_char(observed_at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        ORDER BY observed_at,kind,id),'[]'::jsonb) AS events,
        coalesce(sum(amount) FILTER (WHERE kind='PAYMENT'),0) AS paid,
        coalesce(sum(amount) FILTER (WHERE kind='REFUND'),0) AS refunded,
        coalesce(sum(CASE WHEN kind='REFUND' THEN -amount ELSE amount END) FILTER(WHERE method='CASH'),0) AS cash,
        count(*) FILTER(WHERE kind='UNRECONCILED_ORDER') AS unknown FROM facts
    )
    SELECT jsonb_build_object('version',2,'date',${day}::text,'storeId',${storeId}::text,
      'paid',trim_scale(paid)::text,'refunded',trim_scale(refunded)::text,
      'netCash',CASE WHEN unknown=0 THEN trim_scale(cash)::text END,'unresolved',unknown,'events',events) AS ledger
    FROM summary`;
}
