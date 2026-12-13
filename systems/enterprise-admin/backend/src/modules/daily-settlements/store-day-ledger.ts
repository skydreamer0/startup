import { ledgerQuery } from '../../lib/store-day-query';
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
