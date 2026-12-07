import {requireReconciledDrawers} from '../../lib/shift-cash-reconciliation';
import { activePolicy,guardPostingDay,policyOffice } from '../store-policy/public';
import { taipeiBusinessDay } from '../../lib/business-day';
import { testFinanceEnabled } from '../../lib/test-finance-policy';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { AppError } from '../../lib/errors';
import { parseBusinessDate } from '../../platform/commands/command-metadata.generated';
import { requireCapability } from '../../platform/access/capabilities';
import { requireRequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';

const pageSize = 50;

// The original sale business date and the date of the actual refund are independent.
// A legacy refunded flag has no timestamp or tender evidence. Keep that uncertainty visible.
function ledgerQuery(tenantId: string, storeId: string, day: string) {
  return Prisma.sql`
    WITH day_orders AS (
      SELECT o.id, o.order_number, o.total_amount, o.status, o.payment_status, o.business_date, o.created_at
      FROM orders o WHERE o.tenant_id = ${tenantId} AND o.store_id = ${storeId}
        AND (o.payment_status IN ('paid','partially_refunded','refunded') OR EXISTS (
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
        (o.payment_status = 'partially_refunded' AND (refund.total IS NULL OR refund.total <= 0 OR refund.total >= o.total_amount)) OR
        (o.payment_status = 'refunded' AND refund.total IS DISTINCT FROM o.total_amount) OR
        (o.payment_status = 'paid' AND coalesce(refund.total,0) <> 0)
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

type Scope = ReturnType<typeof requireRequestScope>;

function readView(tx: Prisma.TransactionClient, scope: Scope, date: string, page: number) {
  const offset = (page - 1) * pageSize;
  return tx.$queryRaw<{ result: Prisma.JsonObject }[]>`
    WITH live AS (${ledgerQuery(scope.tenantId, scope.storeId, date)}),
    snapshots AS (SELECT live.ledger AS current, c.snapshot AS saved, c.id, c.recorded_at
      FROM live LEFT JOIN store_day_closes c ON c.tenant_id=${scope.tenantId}
      AND c.store_id=${scope.storeId} AND c.business_date=${date}::date),
    chosen AS (SELECT *,coalesce(saved,current) AS ledger FROM snapshots)
    SELECT (ledger - 'events') || jsonb_build_object(
      'fingerprint',encode(sha256(convert_to(ledger::text,'UTF8')),'hex'),
      'closedId',id,'changedAfterClose',saved IS NOT NULL AND saved<>current,
      'closedAt',recorded_at,'total',jsonb_array_length(ledger->'events'),'page',${page}::integer,
      'pageSize',${pageSize}::integer,'events',coalesce((SELECT jsonb_agg(value ORDER BY ordinal)
        FROM jsonb_array_elements(ledger->'events') WITH ORDINALITY AS items(value, ordinal)
        WHERE ordinal>${offset} AND ordinal<=${offset + pageSize}),'[]'::jsonb)) AS result FROM chosen`;
}

export async function readStoreDay(day: string, page: number) {
  const date = parseBusinessDate(day);
  const scope = requireRequestScope();
  return withScopedTransaction(scope, async (tx) => {
    await requireCapability(tx, scope, 'read:shifts');
    const [row] = await readView(tx, scope, date, page);
    return row.result;
  });
}

export async function closeStoreDay(day: string, fingerprint: string) {
  const date = parseBusinessDate(day);
  const scope = requireRequestScope();
  return withScopedTransaction(scope, async (tx) => {
    await requireCapability(tx, scope, 'manage:shifts');
    if(!testFinanceEnabled()){
      if(!await activePolicy(tx,scope)||!await policyOffice(tx,scope)) throw new AppError(403,'須有生效政策並由門市主管關帳');
      if(date>taipeiBusinessDay().date) throw new AppError(409,'不得關閉未來營業日');
      await guardPostingDay(tx,scope,date,true);
      const existing=await tx.storeDayClose.findFirst({where:{tenantId:scope.tenantId,storeId:scope.storeId,businessDate:new Date(date)}});
      if(!existing)await requireReconciledDrawers(tx,scope,date);
    }
    await tx.$executeRaw`
      WITH live AS (${ledgerQuery(scope.tenantId, scope.storeId, date)})
      INSERT INTO store_day_closes (id,tenant_id,store_id,business_date,actor_id,snapshot,recorded_at)
      SELECT ${randomUUID()},${scope.tenantId},${scope.storeId},${date}::date,${scope.actorId},ledger,now()
      FROM live WHERE encode(sha256(convert_to(ledger::text,'UTF8')),'hex')=${fingerprint}
        AND (ledger->>'unresolved')::int=0
      ON CONFLICT (tenant_id,store_id,business_date) DO NOTHING`;
    const [row] = await readView(tx, scope, date, 1);
    if (!row.result.closedId || row.result.fingerprint !== fingerprint) {
      throw new AppError(409, '交易明細已變動或有待核對的歷史紀錄，請重新查詢');
    }
    return row.result;
  });
}
