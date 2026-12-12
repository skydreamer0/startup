import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { saleExpiryCutoff } from '../../lib/batch-expiry';
import { releasedAtCutoff } from '../../lib/eligible-stock';
import { requireRequestScope } from '../../platform/access/request-context';
import { requireCapability } from '../../platform/access/capabilities';
import { withScopedTransaction } from '../../platform/access/scoped-db';

const positive=(max:number,fallback:number)=>z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().min(1).max(max)).optional().transform(n=>n??fallback);
export const overviewQuery=z.strictObject({
  q:z.string().trim().max(120).optional(),categoryId:z.uuid().optional(),
  risk:z.enum(['all','reorder','sellable-zero','book-zero','near-expiry','expired','restricted','review']).default('all'),
  page:positive(1_000_000,1), limit:positive(100,25),
});
type Input=z.infer<typeof overviewQuery>;

/** Read model only. Known balance is not proof of historical completeness. */
export function inventoryOverview(input:Input, at=new Date()) {
  const scope=requireRequestScope(),{tenantId,storeId}=scope;
  return withScopedTransaction(scope,async tx=>{
    await requireCapability(tx,scope,'read:products');
    const cutoff=saleExpiryCutoff(at);
    const end=new Date(+cutoff + 30*86400_000);
    // Lower-bound tomorrow, upper-bound exclusive day 31. Native timestamps contain UTC.
    const from=Prisma.sql`(${cutoff}::timestamptz AT TIME ZONE 'UTC')`;
    const until=Prisma.sql`(${end}::timestamptz AT TIME ZONE 'UTC')`;
    const risk={
      all:Prisma.sql`TRUE`,reorder:Prisma.sql`FALSE`,'sellable-zero':Prisma.sql`sell=0`,
      'book-zero':Prisma.sql`book_known AND book=0`,'near-expiry':Prisma.sql`near_qty>0`,
      expired:Prisma.sql`expired_qty>0`,restricted:Prisma.sql`blocked_qty>0 OR quarantine_qty>0`,
      review:Prisma.sql`quality<>'confirmed'`,
    }[input.risk];
    // The near-expiry worklist prioritizes physical stock by earliest local expiry,
    // even if quarantined; it never instructs checkout to pick that stock.
    const order=input.risk==='near-expiry'?Prisma.sql`next_expiry ASC NULLS LAST,name,id`:Prisma.sql`name,id`;
    const [result]=await tx.$queryRaw<{total:number;summary:Prisma.JsonObject;items:Prisma.JsonArray}[]>`
      WITH selected AS MATERIALIZED (
        SELECT p.id,p.sku,p.name,p.strength,p.stock_unit_label,p.stock_quantity,c.id AS category_id,c.name AS category_name,
          (p.tenant_id=${storeId} AND NOT t.has_secondary_stock_scope) AS single_store
        FROM products p JOIN tenants t ON t.id=p.tenant_id
        LEFT JOIN product_categories c ON c.id=p.category_id AND c.tenant_id=p.tenant_id
        WHERE p.tenant_id=${tenantId}
          ${input.categoryId?Prisma.sql`AND c.id=${input.categoryId}`:Prisma.empty}
          ${input.q?Prisma.sql`AND (strpos(lower(p.name),lower(${input.q}))>0 OR strpos(lower(p.sku),lower(${input.q}))>0)`:Prisma.empty}
      ), gate AS (
        SELECT EXISTS (SELECT FROM inventory_writer_cutover WHERE generation=2) AS activated
      ), lots AS MATERIALIZED (
        SELECT b.id,b.product_id,b.status,b.expiry_date,b.quantity FROM product_batches b JOIN selected p ON p.id=b.product_id
        WHERE b.tenant_id=${tenantId} AND b.store_id=${storeId}
      ), balances AS MATERIALIZED (
        SELECT s.* FROM stock_balances s JOIN selected p ON p.id=s.product_id WHERE s.tenant_id=${tenantId} AND s.store_id=${storeId}
      ), balances_by_lot AS (
        SELECT product_id,batch_id,sum(quantity) AS qty FROM balances GROUP BY product_id,batch_id
      ), lot_check AS (
        SELECT b.product_id,sum(b.quantity) AS observed_lot_qty,bool_or(b.quantity<>coalesce(s.qty,0)) AS mismatch,bool_or(b.quantity<0) AS negative
        FROM lots b LEFT JOIN balances_by_lot s ON s.product_id=b.product_id AND s.batch_id=b.id GROUP BY b.product_id
      ), entry_rows AS MATERIALIZED (
        SELECT e.product_id,e.batch_id,e.stock_location_id,e.disposition,e.delta FROM stock_entries e
        JOIN selected p ON p.id=e.product_id WHERE e.tenant_id=${tenantId} AND e.store_id=${storeId}
      ), anchored AS (SELECT DISTINCT product_id FROM entry_rows), replay_keys AS (
        SELECT product_id,batch_id,stock_location_id,disposition,quantity::bigint AS delta FROM balances
        UNION ALL SELECT product_id,batch_id,stock_location_id,disposition,-delta::bigint FROM entry_rows
      ), ledger_diff AS (
        SELECT DISTINCT product_id FROM (SELECT product_id FROM replay_keys GROUP BY product_id,batch_id,stock_location_id,disposition
          HAVING sum(delta)<>0) d
      ), historical AS (
        SELECT DISTINCT i.product_id FROM inventory_transactions i JOIN selected p ON p.id=i.product_id
        WHERE i.tenant_id=${tenantId} AND i.store_id=${storeId} AND (i.writer_generation=1 OR (i.writer_generation=0 AND i.source_type IS DISTINCT FROM 'LEGACY_OPENING')
          OR NOT EXISTS(SELECT FROM stock_entries e WHERE (e.movement_id,e.tenant_id,e.store_id,e.product_id)=(i.id,i.tenant_id,i.store_id,i.product_id)))
      ), classified AS (
        SELECT s.*,b.expiry_date,(${releasedAtCutoff(cutoff)}) AS eligible,
          CASE WHEN s.disposition='BLOCKED' OR b.status='BLOCKED' THEN 'BLOCKED'
               WHEN s.disposition='RELEASED' AND b.status='RELEASED' THEN 'RELEASED'
               WHEN s.disposition='QUARANTINE' OR b.status='QUARANTINE' THEN 'QUARANTINE' END AS state,
          l.id AS bin,l.archived_at
        FROM balances s LEFT JOIN lots b ON b.id=s.batch_id AND b.product_id=s.product_id
        LEFT JOIN stock_locations l ON (l.id,l.store_id,l.tenant_id)=(s.stock_location_id,s.store_id,s.tenant_id)
      ), position AS (
        SELECT product_id,count(*) AS lines,sum(quantity) AS book,sum(reserved) AS reserved,
          coalesce(sum(quantity-reserved) FILTER (WHERE eligible),0) AS net,
          coalesce(sum(quantity) FILTER (WHERE state='BLOCKED'),0) AS blocked,
          coalesce(sum(quantity) FILTER (WHERE state='QUARANTINE'),0) AS quarantine,
          coalesce(sum(quantity) FILTER (WHERE expiry_date<${from}),0) AS expired,
          coalesce(sum(quantity) FILTER (WHERE expiry_date>=${from} AND expiry_date<${until}),0) AS near,
          min(expiry_date) FILTER (WHERE quantity>0 AND expiry_date>=${from}) AS next_expiry,
          bool_or(quantity>0 AND (bin IS NULL OR archived_at IS NOT NULL)) AS bad_bin,
          bool_or(quantity>0 AND (expiry_date IS NULL OR state IS NULL)) AS no_lot,
          bool_or(quantity<0) AS negative,bool_or(reserved<0 OR reserved>quantity) AS bad_reservation
        FROM classified GROUP BY product_id
      ), flags AS (
        SELECT p.*,l.observed_lot_qty,s.lines,s.book,s.net,s.blocked,s.quarantine,s.expired,s.near,s.next_expiry,s.reserved,
          coalesce(s.bad_bin,false) AS bad_bin,coalesce(s.bad_reservation,false) AS bad_reservation,
          (NOT gate.activated OR s.lines IS NULL OR a.product_id IS NULL OR h.product_id IS NOT NULL) AS unanchored,
          coalesce(s.no_lot,false) AS no_lot,
          coalesce(s.book NOT BETWEEN -9007199254740991 AND 9007199254740991,false) AS too_large,
          ((s.lines IS NOT NULL AND coalesce(l.mismatch,false)) OR (p.single_store AND s.book IS NOT NULL AND p.stock_quantity<>s.book)) AS lot_mismatch,
          (d.product_id IS NOT NULL) AS ledger_mismatch,
          (coalesce(s.negative,false) OR coalesce(l.negative,false) OR (p.single_store AND p.stock_quantity<0)) AS negative,
          (s.net IS NOT NULL AND s.net>p.stock_quantity) AS pos_limit
        FROM selected p CROSS JOIN gate LEFT JOIN position s ON p.id=s.product_id LEFT JOIN lot_check l ON p.id=l.product_id
          LEFT JOIN anchored a ON a.product_id=p.id LEFT JOIN ledger_diff d ON p.id=d.product_id LEFT JOIN historical h ON p.id=h.product_id
      ), confidence AS (
        SELECT f.*, (unanchored OR no_lot) AS incomplete, NOT(unanchored OR ledger_mismatch OR negative OR too_large) AS book_known,
          NOT(unanchored OR no_lot OR bad_bin OR too_large OR lot_mismatch OR ledger_mismatch OR negative OR bad_reservation OR pos_limit) AS trusted
        FROM flags f
      ), metrics AS (
        SELECT c.*,CASE WHEN trusted THEN net END AS sell,CASE WHEN trusted THEN blocked END AS blocked_qty,
          CASE WHEN trusted THEN quarantine END AS quarantine_qty,CASE WHEN trusted THEN near END AS near_qty,
          CASE WHEN trusted THEN expired END AS expired_qty,
          CASE WHEN lot_mismatch OR ledger_mismatch OR negative OR too_large OR bad_reservation OR pos_limit THEN 'mismatch'
            WHEN incomplete OR bad_bin OR stock_unit_label IS NULL THEN 'incomplete' ELSE 'confirmed' END AS quality
        FROM confidence c
      ), risk_rows AS (SELECT * FROM metrics WHERE (${risk})), page_rows AS (
        SELECT * FROM risk_rows ORDER BY ${order} LIMIT ${input.limit} OFFSET ${(input.page-1)*input.limit}
      ), bins AS (
        SELECT DISTINCT x.product_id,l.id,l.code,l.name FROM page_rows p JOIN classified x ON x.product_id=p.id
        JOIN stock_locations l ON (l.id,l.tenant_id,l.store_id)=(x.bin,x.tenant_id,x.store_id) WHERE x.quantity>0 AND x.archived_at IS NULL
      ), ranked_bins AS (
        SELECT *, row_number() OVER (PARTITION BY product_id ORDER BY code,id) AS pos FROM bins
      ), locations AS (
        SELECT product_id,count(*)::int AS count,jsonb_agg(jsonb_build_object('id',id,'name',name,'code',code) ORDER BY pos)
          FILTER (WHERE pos<=3) AS preview FROM ranked_bins GROUP BY product_id
      ), output AS (
        SELECT p.name,p.id,p.next_expiry,jsonb_build_object('id',p.id,'name',p.name,'sku',p.sku,'categoryId',category_id,'categoryName',category_name,
          'sourceObservations',jsonb_build_object('storedBalanceQuantity',book::text,'physicalBatchProjection',observed_lot_qty::text),
          'strength',strength,'stockUnitLabel',stock_unit_label,'bookQuantity',CASE WHEN book_known OR (book<0 AND NOT too_large) THEN book END,'sellableQuantity',sell,
          'quarantineQuantity',quarantine_qty,'blockedQuantity',blocked_qty,'reservedQuantity',CASE WHEN book_known AND NOT bad_reservation THEN reserved END,
          'expiredQuantity',expired_qty,'nearExpiryQuantity',near_qty,'safetyStock',NULL,
          'nextExpiryDate',CASE WHEN trusted THEN to_char(next_expiry AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei','YYYY-MM-DD') END,
          'bookStockoutState',CASE WHEN NOT book_known THEN 'unknown' WHEN book=0 THEN 'zero' ELSE 'nonzero' END,
          'sellableStockoutState',CASE WHEN sell IS NULL THEN 'unknown' WHEN sell=0 THEN 'zero' ELSE 'nonzero' END,
          'dataQuality',quality,'reasonCodes',array_remove(ARRAY[
            CASE WHEN incomplete THEN 'COVERAGE_UNPROVEN' END,CASE WHEN lot_mismatch THEN 'LOT_BALANCE_MISMATCH' END,
            CASE WHEN ledger_mismatch THEN 'LEDGER_MISMATCH' END,CASE WHEN negative THEN 'NEGATIVE_QUANTITY' END,
            CASE WHEN bad_reservation THEN 'INVALID_RESERVATION' END, CASE WHEN bad_bin THEN 'LOCATION_UNKNOWN' END,
            CASE WHEN too_large THEN 'QUANTITY_RANGE_UNKNOWN' END,CASE WHEN pos_limit THEN 'POS_LIMIT_UNVERIFIED' END,CASE WHEN stock_unit_label IS NULL THEN 'UNIT_UNKNOWN' END,
            'SAFETY_SCOPE_UNKNOWN',CASE WHEN reserved>0 THEN 'RESERVED' END,CASE WHEN blocked_qty>0 THEN 'BLOCKED' END,
            CASE WHEN quarantine_qty>0 THEN 'QUARANTINED' END,CASE WHEN expired_qty>0 THEN 'EXPIRY_DAY_OR_PAST' END,
            CASE WHEN near_qty>0 THEN 'NEAR_EXPIRY' END],NULL),
          'locations',coalesce(l.preview,'[]'),'locationCount',coalesce(l.count,0)) AS item
        FROM page_rows p LEFT JOIN locations l ON l.product_id=p.id
      )
      SELECT (SELECT count(*)::int FROM risk_rows) AS total,(SELECT jsonb_build_object(
        'matchedProducts',count(*),'reorder',NULL,'sellableZero',count(*) FILTER (WHERE sell=0),
        'bookZero',count(*) FILTER (WHERE book_known AND book=0),'nearExpiry',count(*) FILTER (WHERE near_qty>0),
        'expired',count(*) FILTER (WHERE expired_qty>0),'restricted',count(*) FILTER (WHERE blocked_qty>0 OR quarantine_qty>0),
        'review',count(*) FILTER (WHERE quality<>'confirmed')) FROM metrics) AS summary,
        coalesce((SELECT jsonb_agg(item ORDER BY ${order}) FROM output),'[]') AS items`;
    const categories=await tx.productCategory.findMany({where:{tenantId},orderBy:[{name:'asc'},{id:'asc'}],select:{id:true,name:true}});
    return {observedAt:at.toISOString(),storeId,page:input.page,limit:input.limit,...result,categories};
  },'RepeatableRead');
}
