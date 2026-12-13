import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { systemClock, taipeiBusinessDay } from '../../lib/business-day';
import { AppError } from '../../lib/errors';
import { inconsistentRefundStatus, ledgerQuery } from '../../lib/store-day-query';
import { CURRENCY, POLICY_VERSION, testFinanceEnabled } from '../../lib/test-finance-policy';
import { requireTenantId } from '../../lib/tenant.context';
import { currentAccess, requireCapability } from '../../platform/access/capabilities';
import { requireRequestScope, type RequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { taipeiReportPeriod } from './taipei-period';

import { verifyMarginSources } from './posted-margin-evidence';
import { postedMarginQuery } from './posted-margin.generated';
export { postedMarginQuery } from './posted-margin.generated';
type Input = z.infer<typeof postedMarginQuery>;

// Cost flows are read from posted stock, never from a price list. A monetary
// refund has no stock effect. Only the observed physical return can link back to
// an allocation. A disposal removes value again but is not another sale.
function stockFacts({ tenantId, storeId }: RequestScope) {
  return Prisma.sql`
    entry_rows AS MATERIALIZED (
      SELECT movement_id,product_id,batch_id,stock_location_id,disposition,delta,created_at
      FROM stock_entries WHERE tenant_id=${tenantId} AND store_id=${storeId}
    ), entries AS (
      SELECT movement_id,product_id,sum(delta) AS qty,min(created_at) AS posted_at,
        min(batch_id) AS batch_id,min(stock_location_id) AS bin,
        count(DISTINCT (batch_id,stock_location_id))=1 AS same_position,
        count(*)=2 AND count(batch_id)=2 AND count(DISTINCT batch_id)=1
          AND bool_and(disposition='RELEASED') AND count(DISTINCT stock_location_id)=2 AS bin_pair,
        min(stock_location_id) FILTER (WHERE delta<0) AS from_bin,
        min(stock_location_id) FILTER (WHERE delta>0) AS to_bin,
        max(delta) AS credit
      FROM entry_rows GROUP BY movement_id,product_id
    ), layers AS (
      SELECT movement_id,product_id,min(quantity) AS qty,min(unit_cost) AS price,min(batch_id) AS batch_id,
        min(stock_location_id) AS bin
      FROM receipt_cost_layers WHERE tenant_id=${tenantId} AND store_id=${storeId}
      GROUP BY movement_id,product_id HAVING count(*)=1
    ), allocations AS (
      SELECT movement_id,product_id,order_id,order_item_id,sum(quantity) AS qty,
        CASE WHEN bool_and(cost_evidence->>'amount' IS NOT NULL)
          THEN sum((cost_evidence->>'amount')::numeric) END AS amount
      FROM sale_batch_allocations WHERE tenant_id=${tenantId} AND store_id=${storeId}
      GROUP BY movement_id,product_id,order_id,order_item_id
    ), flows AS MATERIALIZED (
      SELECT m.product_id,m.source_type,m.source_id,m.reference_id,e.qty,original.order_id AS original_id,
        (m.writer_generation=2 AND m.type='OUT' AND m.source_type='SALE'
          AND e.qty<0 AND -e.qty=a.qty AND m.quantity=a.qty) AS posted_sale,
        -- A sale may wait across midnight. Its saved business date has
        -- priority over a stock-entry timestamp defaulted at transaction start.
        coalesce(o.business_date::timestamp AT TIME ZONE 'Asia/Taipei',e.posted_at,
          m.created_at AT TIME ZONE 'UTC') AS posted_at,
        CASE WHEN m.writer_generation<>2 OR e.qty IS NULL THEN NULL
          WHEN m.type='IN' AND m.source_type IN ('INITIAL_RECEIPT','RECEIPT_DELIVERY')
            AND e.same_position AND e.batch_id=m.batch_id AND l.bin IS NOT DISTINCT FROM m.stock_location_id
            AND e.bin IS NOT DISTINCT FROM l.bin AND l.price=m.cost_price_at_receipt AND l.batch_id=m.batch_id AND l.qty=e.qty AND e.qty=m.quantity
            THEN l.price*e.qty
          WHEN m.type='OUT' AND m.source_type='SALE' AND -e.qty=a.qty AND m.quantity=a.qty
            THEN -a.amount
          WHEN m.type='DISPOSITION_TRANSFER' AND e.qty=0 THEN 0
          -- An internal move changes position only. Require both actual legs
          -- in the same lot. A missing leg must leave the amount unconfirmed.
          WHEN m.type='LOCATION_TRANSFER' AND m.source_type='STOCK_MOVE' AND e.bin_pair AND e.qty=0
            AND m.quantity>0 AND m.quantity=e.credit AND m.batch_id=e.batch_id
            AND m.stock_location_id=e.from_bin AND m.reference_id=e.to_bin THEN 0
          WHEN ((m.type='PHYSICAL_RETURN' AND m.source_type='PHYSICAL_RETURN' AND r.movement_id=m.id
                   AND r.quantity=e.qty AND m.quantity=e.qty AND m.source_revision=original.id)
                 OR (m.type='RETURN_DISPOSITION' AND m.source_type='RETURN_DISPOSITION'
                   AND e.qty=m.quantity AND e.qty<0 AND -e.qty<=r.quantity))
            AND e.same_position AND e.batch_id=m.batch_id AND e.bin=m.stock_location_id AND e.bin=r.stock_location_id
            AND r.batch_id=original.batch_id AND m.batch_id=r.batch_id AND r.quantity<=original.quantity
            THEN CASE WHEN abs(e.qty)=original.quantity THEN sign(e.qty::numeric)*(original.cost_evidence->>'amount')::numeric
                      ELSE e.qty*(original.cost_evidence->>'unitCost')::numeric END
        END AS value
      FROM inventory_transactions m
      LEFT JOIN entries e ON e.movement_id=m.id AND e.product_id=m.product_id
      LEFT JOIN orders o ON m.source_type='SALE' AND (o.id,o.store_id,o.tenant_id)=(m.reference_id,m.store_id,m.tenant_id)
      LEFT JOIN layers l ON l.movement_id=m.id AND l.product_id=m.product_id
      LEFT JOIN allocations a ON (a.movement_id,a.product_id,a.order_id,a.order_item_id)=
        (m.id,m.product_id,m.reference_id,m.source_id)
      LEFT JOIN physical_returns r ON m.source_type IN ('PHYSICAL_RETURN','RETURN_DISPOSITION')
        AND (r.id,r.tenant_id,r.store_id,r.product_id)=(m.source_id,m.tenant_id,m.store_id,m.product_id)
      LEFT JOIN sale_batch_allocations original ON (original.id,original.tenant_id,original.store_id,original.product_id)=
        (r.allocation_id,r.tenant_id,r.store_id,r.product_id)
      WHERE m.tenant_id=${tenantId} AND m.store_id=${storeId}
    ), sold AS (
      SELECT product_id,reference_id AS order_id,source_id AS line_id,-sum(qty) AS qty,
        CASE WHEN bool_and(value IS NOT NULL) THEN -sum(value) END AS cost
      FROM flows WHERE source_type='SALE' GROUP BY product_id,reference_id,source_id
    ), capital AS (
      SELECT product_id,
        CASE WHEN bool_and(value IS NOT NULL) FILTER (WHERE posted_at<starts)
          THEN sum(value) FILTER (WHERE posted_at<starts) END AS opening,
        CASE WHEN bool_and(value IS NOT NULL) THEN sum(value) END AS closing,
        sum(qty) FILTER (WHERE posted_at<starts) AS opening_units,sum(qty) AS units
      FROM flows CROSS JOIN bounds WHERE posted_at<ends GROUP BY product_id
    )`;
}

// A current balance must agree with replay at the same lot, bin and state.
// Never use a global product counter for tenants with multiple stock scopes.
// Historical months use their contemporaneous flows, not today's projection.
function stockCheck({ tenantId, storeId }: RequestScope) {
  return Prisma.sql`
    balances AS MATERIALIZED (
      SELECT product_id,batch_id,stock_location_id,disposition,quantity
      FROM stock_balances CROSS JOIN bounds WHERE tenant_id=${tenantId} AND store_id=${storeId} AND NOT complete
    ), position_deltas AS (
      SELECT product_id,batch_id,stock_location_id,disposition,quantity::bigint AS delta FROM balances
      UNION ALL
      SELECT product_id,batch_id,stock_location_id,disposition,-delta::bigint FROM entry_rows CROSS JOIN bounds
      WHERE NOT complete
    ), lots AS (
      SELECT product_id,id AS batch_id,quantity::bigint AS delta FROM product_batches CROSS JOIN bounds
      WHERE tenant_id=${tenantId} AND store_id=${storeId} AND NOT complete
      UNION ALL SELECT product_id,batch_id,-quantity::bigint FROM balances
    ), discrepancies AS (
      SELECT product_id FROM position_deltas GROUP BY product_id,batch_id,stock_location_id,disposition HAVING sum(delta)<>0
      UNION SELECT product_id FROM lots GROUP BY product_id,batch_id HAVING sum(delta)<>0
      UNION SELECT product_id FROM balances WHERE quantity<0
      UNION SELECT p.id FROM products p JOIN tenants t ON p.tenant_id=t.id CROSS JOIN bounds
        LEFT JOIN (SELECT product_id,sum(quantity) AS qty FROM balances GROUP BY product_id) s ON s.product_id=p.id
        WHERE NOT complete AND p.tenant_id=${tenantId} AND p.tenant_id=${storeId}
          AND NOT t.has_secondary_stock_scope AND p.stock_quantity<>coalesce(s.qty,0)
    )`;
}

// Bounded to at most one calendar month. Use the same day query as checkout
// settlement, including actual tender IDs and the complete stored close snapshot.
function dayFacts({ tenantId, storeId }: RequestScope) {
  return Prisma.sql`
    days AS (
      SELECT d.day,live.ledger,c.snapshot
      FROM bounds CROSS JOIN LATERAL (
        SELECT start_date+n AS day FROM generate_series(0,end_date-start_date-1) AS n
      ) d
      CROSS JOIN LATERAL (${ledgerQuery(tenantId, storeId, Prisma.sql`d.day`)}) live
      LEFT JOIN store_day_closes c ON c.tenant_id=${tenantId} AND c.store_id=${storeId} AND c.business_date=d.day
    ), settlement AS (
      SELECT sum((ledger->>'paid')::numeric) AS paid, sum((ledger->>'refunded')::numeric) AS paid_back,
        CASE WHEN bool_and(ledger->>'netCash' IS NOT NULL) THEN sum((ledger->>'netCash')::numeric) END AS cash,
        sum((ledger->>'unresolved')::int) AS unresolved,
        count(*) FILTER (WHERE snapshot=ledger) AS matched,
        count(*) FILTER (WHERE snapshot IS NOT NULL AND snapshot<>ledger) AS changed,
        count(*) FILTER (WHERE snapshot IS NULL AND jsonb_array_length(ledger->'events')>0) AS unclosed,
        -- Keep the comparison on the full ledger. Return only daily totals
        -- from those same observations, never order IDs or individual events.
        coalesce(jsonb_agg(jsonb_build_object(
          'businessDate',ledger->>'date','paid',ledger->>'paid','paidBack',ledger->>'refunded',
          'netCash',ledger->>'netCash','unresolvedOrders',(ledger->>'unresolved')::int,
          'closeStatus',CASE WHEN snapshot IS NULL THEN 'UNCLOSED' WHEN snapshot=ledger THEN 'MATCHED' ELSE 'CHANGED' END
        ) ORDER BY day) FILTER (WHERE snapshot IS NOT NULL OR jsonb_array_length(ledger->'events')>0),'[]'::jsonb) AS daily
      FROM days
    )`;
}

function financialFacts({ tenantId, storeId }: RequestScope) {
  return Prisma.sql`
    payouts AS (
      SELECT f.*,sum(f.quantity) OVER (PARTITION BY f.order_item_id) AS line_qty,
        sum(f.amount) OVER (PARTITION BY f.order_item_id) AS line_total,
        sum(f.amount) OVER (PARTITION BY f.payment_id) AS payment_total
      FROM refund_facts f CROSS JOIN bounds WHERE f.tenant_id=${tenantId} AND f.store_id=${storeId}
        AND f.business_date<end_date
    ), returns_in_period AS (
      SELECT product_id,original_id,value FROM flows CROSS JOIN bounds
      WHERE source_type='PHYSICAL_RETURN' AND posted_at>=starts AND posted_at<ends
    ), order_scope AS (
      SELECT o.id,true AS this_month
      FROM orders o CROSS JOIN bounds
      WHERE o.tenant_id=${tenantId} AND o.store_id=${storeId}
        AND (o.status IN ('completed','refunded') OR o.payment_status IN ('paid','partially_refunded','refunded')
          OR EXISTS (SELECT FROM order_payments p WHERE (p.order_id,p.store_id,p.tenant_id)=(o.id,o.store_id,o.tenant_id))
          OR EXISTS (SELECT FROM sold s WHERE s.order_id=o.id))
        AND ((o.business_date>=start_date AND o.business_date<end_date) OR
          (o.business_date IS NULL AND (o.created_at AT TIME ZONE 'UTC')>=starts AND (o.created_at AT TIME ZONE 'UTC')<ends))
      UNION ALL SELECT order_id,false FROM payouts CROSS JOIN bounds WHERE business_date>=start_date
      UNION ALL SELECT original_id,false FROM returns_in_period
    ), relevant AS (
      SELECT id,bool_or(this_month) AS this_month FROM order_scope GROUP BY id
    ), line_totals AS (
      SELECT i.order_id, sum(i.net_amount) AS amount,
        bool_and(i.net_amount IS NOT NULL AND i.net_amount>=0 AND i.quantity>0
          AND i.final_unit_price IS NOT NULL AND i.discount_rate_exact IS NOT NULL) AS valid
      FROM order_items i JOIN relevant o ON o.id=i.order_id
      WHERE i.tenant_id=${tenantId} AND i.store_id=${storeId} GROUP BY i.order_id
    ), tender AS (
      SELECT p.order_id,sum(p.amount) AS amount,bool_and(p.amount>=0) AS valid
      FROM order_payments p JOIN relevant o ON o.id=p.order_id
      WHERE p.tenant_id=${tenantId} AND p.store_id=${storeId} GROUP BY p.order_id
    ), refund_history AS (
      SELECT f.order_id,sum(f.amount) AS total FROM refund_facts f JOIN relevant o ON o.id=f.order_id
      WHERE f.tenant_id=${tenantId} AND f.store_id=${storeId} GROUP BY f.order_id
    ), verified AS (
      SELECT o.id,r.this_month,o.finance_policy_version,o.business_date,i.order_id IS NULL AS missing_lines,
        -- One observation per order, independent of the number of products,
        -- allocations and pages. Even a zero payment row is tender evidence.
        (r.this_month AND o.status='pending' AND o.payment_status='unpaid'
          AND t.order_id IS NULL AND refund.order_id IS NULL AND EXISTS (
            SELECT FROM flows f JOIN order_items line ON (line.id,line.order_id,line.product_id)=
              (f.source_id,f.reference_id,f.product_id)
            WHERE f.posted_sale AND f.reference_id=o.id
              AND line.tenant_id=o.tenant_id AND line.store_id=o.store_id
          )) AS pending_unpaid,
        (o.status='completed' AND o.payment_status IN ('paid','partially_refunded','refunded')
          AND NOT (${inconsistentRefundStatus})
          AND o.business_date IS NOT NULL AND o.shift_id IS NOT NULL
          AND ((${testFinanceEnabled()} AND o.finance_policy_version=${POLICY_VERSION}) OR EXISTS (
            SELECT FROM store_policy_events p JOIN store_policy_events a
              ON (a.tenant_id,a.store_id,a.proposal_id)=(p.tenant_id,p.store_id,p.id)
            WHERE p.tenant_id=o.tenant_id AND p.store_id=o.store_id AND p.kind='PROPOSE' AND a.kind='ACTIVATE'
              AND o.finance_policy_version='RC1:'||p.id))
          AND i.valid AND i.amount=o.total_amount AND t.valid AND t.amount=o.total_amount) IS TRUE AS valid
      FROM relevant r JOIN orders o ON o.id=r.id AND o.tenant_id=${tenantId} AND o.store_id=${storeId}
      LEFT JOIN line_totals i ON i.order_id=o.id LEFT JOIN tender t ON t.order_id=o.id
      LEFT JOIN refund_history refund ON refund.order_id=o.id
    ), events AS (
      SELECT i.product_id,CASE WHEN v.valid THEN i.quantity END AS qty,CASE WHEN v.valid THEN i.net_amount END AS sales,
        0::numeric AS refunded, CASE WHEN s.qty=i.quantity THEN s.cost END AS cost,0::numeric AS reversal
      FROM verified v JOIN order_items i ON i.order_id=v.id AND i.tenant_id=${tenantId} AND i.store_id=${storeId}
      LEFT JOIN sold s ON (s.product_id,s.order_id,s.line_id)=(i.product_id,i.order_id,i.id)
      WHERE v.this_month
      UNION ALL
      SELECT i.product_id,0,0,CASE WHEN f.method=p.method AND f.payment_total<=p.amount AND f.line_total<=i.net_amount
        AND f.line_qty<=i.quantity AND f.currency=${CURRENCY} AND f.shift_id IS NOT NULL
        AND f.policy_version=v.finance_policy_version AND v.valid AND f.business_date>=v.business_date
        THEN f.amount END,0,0
      FROM payouts f JOIN order_items i ON (i.id,i.order_id,i.tenant_id,i.store_id)=(f.order_item_id,f.order_id,f.tenant_id,f.store_id)
      JOIN verified v ON v.id=f.order_id
      JOIN order_payments p ON (p.id,p.order_id,p.tenant_id,p.store_id)=(f.payment_id,f.order_id,f.tenant_id,f.store_id)
      CROSS JOIN bounds WHERE f.business_date>=start_date
      UNION ALL
      SELECT r.product_id,0,0,0,0,CASE WHEN v.valid THEN r.value END
      FROM returns_in_period r LEFT JOIN verified v ON v.id=r.original_id
    ), products_in_period AS (
      SELECT product_id,CASE WHEN bool_and(qty IS NOT NULL) THEN sum(qty) END AS qty,
        CASE WHEN bool_and(sales IS NOT NULL) THEN sum(sales) END AS sales,
        CASE WHEN bool_and(refunded IS NOT NULL) THEN sum(refunded) END AS refunded,
        CASE WHEN bool_and(cost IS NOT NULL) THEN sum(cost) END AS cost,
        CASE WHEN bool_and(reversal IS NOT NULL) THEN sum(reversal) END AS reversal
      FROM events GROUP BY product_id
    )`;
}

// Decimal values cross the wire as strings. NULL suppresses a partial sum when
// any contributing product lacks its source. A zero cost is still valid.
export function postedMarginSql(scope: RequestScope, input: Input) {
  const { tenantId } = scope;
  const { calendar, instants } = taipeiReportPeriod(input.period);
  const sort = {
    margin: Prisma.sql`margin`, revenue: Prisma.sql`revenue`, quantity: Prisma.sql`qty`,
    capital: Prisma.sql`closing`, inactive: Prisma.sql`inactive`,
  }[input.sort];
  const order = Prisma.sql`${sort} DESC NULLS LAST,sku,id`;
  return Prisma.sql`
    WITH bounds AS (
      SELECT ${calendar.gte.toISOString().slice(0, 10)}::date AS start_date,
        ${calendar.lt.toISOString().slice(0, 10)}::date AS end_date,
        ${instants.gte}::timestamptz AS starts,${instants.lt}::timestamptz AS ends,
        statement_timestamp()>=${instants.lt}::timestamptz AS complete,
        EXISTS(SELECT FROM inventory_writer_cutover WHERE generation=2) AS cutover
    ), ${stockFacts(scope)}, ${stockCheck(scope)}, ${dayFacts(scope)}, ${financialFacts(scope)},
    rows AS (
      SELECT p.id,p.name,p.sku,CASE WHEN f.product_id IS NULL THEN 0 ELSE f.qty END AS qty,
        CASE WHEN f.product_id IS NULL THEN 0 ELSE f.sales END AS sales,
        CASE WHEN f.product_id IS NULL THEN 0 ELSE f.refunded END AS refunded,
        CASE WHEN f.product_id IS NULL THEN 0 ELSE f.cost END AS cost,
        CASE WHEN f.product_id IS NULL THEN 0 ELSE f.reversal END AS reversal,
        CASE WHEN cutover AND c.opening>=0 AND c.opening_units>=0 THEN c.opening END AS opening,
        CASE WHEN cutover AND d.product_id IS NULL AND c.closing>=0 AND c.units>=0 THEN c.closing END AS closing,
        d.product_id IS NOT NULL AS drift,c.opening_units,c.units,complete
      FROM products p CROSS JOIN bounds LEFT JOIN products_in_period f ON f.product_id=p.id
      LEFT JOIN capital c ON c.product_id=p.id LEFT JOIN discrepancies d ON d.product_id=p.id
      WHERE p.tenant_id=${tenantId} AND (f.product_id IS NOT NULL OR c.product_id IS NOT NULL OR d.product_id IS NOT NULL)
    ), metrics AS (
      SELECT *,sales-refunded AS revenue,cost-reversal AS cogs,
        sales-refunded-cost+reversal AS margin,
        CASE WHEN complete AND opening+closing>0 THEN round(2*(cost-reversal)/(opening+closing),4) END AS turnover,
        -- Zero linked sales do not establish inactivity when an original
        -- receipt in this month has no product rows. A proven sale, or no
        -- stock at either boundary, still rules out whole-month inactivity.
        CASE WHEN complete AND qty IS NOT NULL AND opening IS NOT NULL AND closing IS NOT NULL THEN
          CASE WHEN qty>0 OR opening_units=0 OR units=0 THEN 0
               WHEN NOT EXISTS (SELECT FROM verified WHERE this_month AND missing_lines) THEN closing END
        END AS inactive
      FROM rows
    ), totals AS (
      SELECT count(*)::int AS total,
        (SELECT count(*)::int FROM verified WHERE pending_unpaid) AS pending_unpaid,
        count(*) FILTER (WHERE margin IS NULL)::int AS missing,
        count(*) FILTER (WHERE drift)::int AS discrepancies,
        CASE WHEN count(sales)=count(*) AND NOT EXISTS (SELECT FROM verified WHERE this_month AND NOT valid) THEN coalesce(sum(sales),0) END AS sales,
        CASE WHEN count(refunded)=count(*) THEN coalesce(sum(refunded),0) END AS refunded,
        -- A legacy receipt can have tender without item rows. No product is
        -- available to carry a NULL into the aggregate in that case.
        CASE WHEN count(cost)=count(*) AND NOT EXISTS (SELECT FROM verified WHERE this_month AND missing_lines)
          THEN coalesce(sum(cost),0) END AS cost,
        CASE WHEN count(reversal)=count(*) THEN coalesce(sum(reversal),0) END AS reversal,
        CASE WHEN count(opening)=count(*) THEN sum(opening) END AS opening,
        CASE WHEN count(closing)=count(*) THEN sum(closing) END AS closing,
        CASE WHEN count(inactive)=count(*) AND NOT EXISTS (SELECT FROM verified WHERE this_month AND missing_lines)
          THEN sum(inactive) END AS inactive
      FROM metrics
    ), summary AS (
      SELECT *,sales-refunded AS revenue,cost-reversal AS cogs,
        (sales=paid AND refunded=paid_back AND unresolved=0 AND changed=0) IS TRUE AS reconciled
      FROM totals CROSS JOIN settlement CROSS JOIN bounds
    ), page AS (
      SELECT * FROM metrics ORDER BY ${order} LIMIT ${input.limit} OFFSET ${(input.page - 1) * input.limit}
    )
    SELECT total,statement_timestamp() AS "observedAt",complete,daily AS days,
      ARRAY(SELECT id FROM verified WHERE valid ORDER BY id) AS "proofIds",
      jsonb_build_object('sales',trim_scale(sales)::text,'refunded',trim_scale(refunded)::text,
        'revenue',trim_scale(revenue)::text,'saleCost',trim_scale(cost)::text,
        'returnCost',trim_scale(reversal)::text,'cogs',trim_scale(cogs)::text,
        'margin',CASE WHEN reconciled THEN trim_scale(revenue-cogs)::text END,
        'capital',trim_scale(closing)::text,'openingCapital',trim_scale(opening)::text,
        'turnover',CASE WHEN complete AND opening+closing>0 THEN trim_scale(round(2*cogs/(opening+closing),4))::text END,
        'inactiveCapital',trim_scale(inactive)::text,'missingProducts',missing,'stockMismatches',discrepancies,
        'paid',trim_scale(paid)::text,'paidBack',trim_scale(paid_back)::text,
        'netCash',trim_scale(cash)::text,'unresolvedOrders',unresolved,'pendingUnpaidOrders',pending_unpaid,
        'matchedDays',matched,
        'changedDays',changed,'unclosedDays',unclosed,'reconciled',reconciled) AS summary,
      coalesce((SELECT jsonb_agg(jsonb_build_object('id',id,'sku',sku,'name',name,'quantity',qty::text,
        'sales',trim_scale(sales)::text,'refunded',trim_scale(refunded)::text,
        'revenue',trim_scale(revenue)::text,'saleCost',trim_scale(cost)::text,'returnCost',trim_scale(reversal)::text,
        'cogs',trim_scale(cogs)::text,'margin',trim_scale(margin)::text,
        'marginPct',CASE WHEN revenue>0 THEN trim_scale(round(100*margin/revenue,2))::text END,
        'openingCapital',trim_scale(opening)::text,'capital',trim_scale(closing)::text,
        'stockMismatch',drift,'turnover',trim_scale(turnover)::text,'inactiveCapital',trim_scale(inactive)::text)
        ORDER BY ${order}) FROM page),'[]'::jsonb) AS items
    FROM summary`;
}

export const readerGrants = ['read:reports', 'read:products', 'read:shifts'] as const;

// The report query needs a consistent snapshot. Do the final permission
// check in a new transaction so a revocation during export is visible.
export function confirmPostedMarginAccess() {
  const scope = requireRequestScope();
  return withScopedTransaction(scope, async tx => {
    const access = await currentAccess(tx, scope);
    if (!['starter', 'pro'].includes(access.plan) ||
      readerGrants.some(name => !access.permissions.includes(name))) {
      throw new AppError(403, '報表存取權已變更，請重新確認');
    }
  });
}

export async function readPostedMargin(input: Input) {
  requireTenantId();
  const scope = requireRequestScope();
  if (input.period > taipeiBusinessDay(systemClock()).date.slice(0, 7)) {
    throw new AppError(400, '請選擇已開始的台北營業月份');
  }
  return withScopedTransaction(scope, async tx => {
    for (const permission of readerGrants) {
      await requireCapability(tx, scope, permission);
    }
    const store = await tx.store.findFirst({
      where: { id: scope.storeId, tenantId: scope.tenantId, archivedAt: null },
      select: { code: true, name: true },
    });
    if (!store) throw new AppError(403, 'Store access denied');
    const [result] = await tx.$queryRaw<{
      proofIds: string[]; observedAt: Date; complete: boolean; total: number; summary: Prisma.JsonObject;
      items: Prisma.JsonObject[]; days: Prisma.JsonObject[];
    }[]>`${postedMarginSql(scope, input)}`;
    const { proofIds, observedAt, ...values } = result;
    await verifyMarginSources(tx, scope, proofIds);
    const page = { ...input, basis: 'POSTED_V1' as const, store, ...values };
    // An export repeats this exact authorized read. Bind the displayed page,
    // daily totals and whole-month summary to this reader and store. A later
    // observation alone is not a data change. The digest confers no access.
    const pageFingerprint = createHash('sha256').update(JSON.stringify([
      scope.tenantId, scope.storeId, scope.actorId, page,
    ])).digest('hex');
    return { ...page, observedAt, pageFingerprint };
  }, 'RepeatableRead');
}
