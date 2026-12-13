import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { withWorkerScope } from './worker-scope';
import { verifiedReceiptCommand } from './receipt-source';
import type { RequestScope } from '../access/request-context';

type Lease = Readonly<{eventId: string; owner: string; fence: number}>;
type Claim = {status: 'IDLE' | 'DEAD'} | {status: 'CLAIMED'; lease: Lease};
const scopedReport = <T>(scope: RequestScope, work: (tx: Prisma.TransactionClient, recheck:()=>Promise<void>) => Promise<T>) =>
  withWorkerScope(scope, ['read:reports'], work);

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
  const [row] = await tx.$queryRaw<{ command_id: string }[]>`
    WITH locked AS MATERIALIZED (
      SELECT command_id,lease_until FROM receipt_posted_events WHERE event_id=${lease.eventId}
        AND tenant_id=${scope.tenantId} AND store_id=${scope.storeId}
        AND state='RUNNING' AND lease_owner=${lease.owner} AND fence=${lease.fence} FOR UPDATE
    ) SELECT command_id FROM locked WHERE lease_until>clock_timestamp()`;
  return row;
}

export function renewReceiptLease(scope: RequestScope, lease: Lease, leaseMs: number) {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 300_000) throw new RangeError('Invalid lease duration');
  return scopedReport(scope, async (tx,recheck) => {
    if (!await lockEvent(tx, scope, lease)) return false;
    await recheck();
    return (await tx.$executeRaw`UPDATE receipt_posted_events
      SET lease_until=clock_timestamp() + ${leaseMs} * interval '1 millisecond'
      WHERE event_id=${lease.eventId} AND tenant_id=${scope.tenantId} AND store_id=${scope.storeId}
        AND state='RUNNING' AND lease_owner=${lease.owner} AND fence=${lease.fence}
        AND lease_until>clock_timestamp()`) === 1;
  });
}

export async function indexReceipt(scope: RequestScope, lease: Lease) {
  const lost = new Error('Projection lease expired');
  try {
    return await scopedReport(scope, async (tx,recheck) => {
      const row = await lockEvent(tx, scope, lease);
      if (!row) return false;
      await recheck();
      // Each event is its own immutable delivery. Other deliveries on the
      // same purchase line can finish first. Never infer a missing version.
      if (!await verifiedReceiptCommand(tx, scope, lease.eventId, row.command_id)) return false;
      await recheck();
      // The immutable report index row is this consumer's dedup receipt.
      // A blocked projection must still hold the lease and grant afterwards.
      const inserted = await tx.$executeRaw`INSERT INTO receipt_posted_index(event_id,tenant_id,store_id)
        SELECT event_id,tenant_id,store_id FROM receipt_posted_events
        WHERE event_id=${lease.eventId} AND tenant_id=${scope.tenantId} AND store_id=${scope.storeId}
          AND command_id=${row.command_id} AND state='RUNNING' AND lease_owner=${lease.owner}
          AND fence=${lease.fence} AND lease_until>clock_timestamp()`;
      if (inserted !== 1) return false;
      await recheck();
      const changed = await tx.$executeRaw`UPDATE receipt_posted_events SET state='DONE',lease_owner=NULL,lease_until=NULL
        WHERE event_id=${lease.eventId} AND tenant_id=${scope.tenantId} AND store_id=${scope.storeId}
          AND state='RUNNING' AND lease_owner=${lease.owner} AND fence=${lease.fence} AND lease_until>clock_timestamp()`;
      if (changed !== 1) throw lost;
      return true;
    });
  } catch (error) {
    if (error === lost) return false;
    throw error;
  }
}
