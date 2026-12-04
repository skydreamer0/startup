import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { requireCapability } from '../access/capabilities';
import type { RequestScope } from '../access/request-context';
import { assertDatabaseWriteOpen } from '../recovery/runtime-hold';
import { AppError } from '../../lib/errors';
import { withScopedTransaction } from '../access/scoped-db';

type Lease = Readonly<{eventId: string; owner: string; fence: number}>;
type Claim = {status: 'IDLE' | 'DEAD'} | {status: 'CLAIMED'; lease: Lease};
const scopedReport = <T>(scope: RequestScope, work: (tx: Prisma.TransactionClient) => Promise<T>) =>
  withScopedTransaction(scope, async tx => {
    // Cooperating owner: ACCESS EXCLUSIVE on the same relation BEFORE
    // stamping the database marker in the same transaction. The worker must
    // see a fresh snapshot AFTER acquiring its lock; fail closed otherwise.
    await tx.$executeRaw`LOCK TABLE public.receipt_posted_events IN ACCESS SHARE MODE`;
    const [row] = await tx.$queryRaw<{ freshSnapshot: boolean }[]>`
      SELECT current_setting('transaction_isolation') = 'read committed' AS "freshSnapshot"`;
    if (row?.freshSnapshot !== true) {
      throw new AppError(503, '無法驗證收據背景作業的寫入狀態。', 'RECEIPT_WORKER_ISOLATION_UNSUPPORTED');
    }
    await assertDatabaseWriteOpen(tx);
    // The lock may have blocked. Re-check membership and current grants before
    // any mutation; a pre-lock grant can be revoked without removing membership.
    await requireCapability(tx, scope, 'read:reports');
    return work(tx);
  });

export function claimReceipt(scope: RequestScope, leaseMs = 30_000): Promise<Claim> {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 300_000) throw new RangeError('Invalid lease duration');
  const owner = randomUUID();
  return scopedReport(scope, async tx => {
    const row = (await tx.$queryRaw<{event_id: string; fence: number; state: string}[]>`
      WITH next AS (
        SELECT event_id FROM receipt_posted_events
        WHERE tenant_id=${scope.tenantId} AND store_id=${scope.storeId}
          AND state IN ('READY','RUNNING')
          AND (state='READY' OR (state='RUNNING' AND lease_until<=clock_timestamp()))
        ORDER BY occurred_at,event_id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE receipt_posted_events e SET
        state=CASE WHEN fence=5 THEN 'DEAD' ELSE 'RUNNING' END,
        lease_owner=CASE WHEN fence=5 THEN NULL ELSE ${owner} END,
        lease_until=CASE WHEN fence=5 THEN NULL ELSE clock_timestamp() + ${leaseMs} * interval '1 millisecond' END,
        fence=LEAST(fence+1,5)
      FROM next WHERE e.event_id=next.event_id RETURNING e.event_id,e.fence,e.state`)[0];
    if (!row) return {status: 'IDLE'};
    if (row.state === 'DEAD') return {status: 'DEAD'};
    return {status: 'CLAIMED', lease: {eventId: row.event_id, owner, fence: row.fence}};
  });
}

async function lockEvent(tx: Prisma.TransactionClient, scope: RequestScope, lease: Lease) {
  // Check expiry AFTER actually acquiring the row lock; do not authorize an
  // expired claim with a timestamp observed before lock contention.
  await tx.$queryRaw`SELECT event_id FROM receipt_posted_events WHERE event_id=${lease.eventId}
    AND tenant_id=${scope.tenantId} AND store_id=${scope.storeId} FOR UPDATE`;
}

export function renewReceiptLease(scope: RequestScope, lease: Lease, leaseMs: number) {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 300_000) throw new RangeError('Invalid lease duration');
  return scopedReport(scope, async tx => {
    await lockEvent(tx, scope, lease);
    return (await tx.$executeRaw`UPDATE receipt_posted_events
      SET lease_until=clock_timestamp() + ${leaseMs} * interval '1 millisecond'
      WHERE event_id=${lease.eventId} AND tenant_id=${scope.tenantId} AND store_id=${scope.storeId}
        AND state='RUNNING' AND lease_owner=${lease.owner} AND fence=${lease.fence}
        AND lease_until>clock_timestamp()`) === 1;
  });
}

export function indexReceipt(scope: RequestScope, lease: Lease) {
  return scopedReport(scope, async tx => {
    await lockEvent(tx, scope, lease);
    const changed = await tx.$executeRaw`UPDATE receipt_posted_events SET state='DONE',lease_owner=NULL,lease_until=NULL
      WHERE event_id=${lease.eventId} AND tenant_id=${scope.tenantId} AND store_id=${scope.storeId}
        AND state='RUNNING' AND lease_owner=${lease.owner} AND fence=${lease.fence} AND lease_until>clock_timestamp()`;
    if (changed !== 1) return false;
    // The immutable report index row IS this one consumer's dedup receipt.
    // No external IO inside this transaction; retries cannot repeat a remote side effect.
    await tx.$executeRaw`INSERT INTO receipt_posted_index(event_id,tenant_id,store_id)
      VALUES (${lease.eventId},${scope.tenantId},${scope.storeId})`;
    return true;
  });
}
