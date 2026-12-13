import { createHash } from 'node:crypto';
import { z } from 'zod';
import { basePrisma } from '../../lib/prisma';
import { AppError } from '../../lib/errors';
import { requireCapability } from '../../platform/access/capabilities';
import type { RequestScope } from '../../platform/access/request-context';
import { assertRuntimeRole } from '../../platform/access/runtime-role';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { assertRecoveryWritesAllowed, prepareRecoveryRuntime } from '../../platform/recovery/runtime-hold';
import { expireReservation, fulfillCapabilities } from './reservations.service';

type Pending = { reservationId: string; expectedRevision: number };

function identity({ tenantId, storeId, actorId }: RequestScope, { reservationId, expectedRevision }: Pending) {
  // UUIDv8 from the scoped occurrence. A retry is bound to the same demand revision.
  const digest = createHash('sha256').update(JSON.stringify([
    'pharmacy.reservation.expire.v1', tenantId, storeId, actorId, reservationId, expectedRevision,
  ])).digest('hex');
  return [digest.slice(0, 8), digest.slice(8, 12), '8' + digest.slice(13, 16),
    '8' + digest.slice(17, 20), digest.slice(20, 32)].join('-');
}

// One bounded pass, no cross-store sweep or timer. Pending work is the durable
// latest revision itself. Competing processes still post through the command UoW.
export async function expireDueReservations(scope: RequestScope) {
  await assertRuntimeRole(basePrisma);
  assertRecoveryWritesAllowed(await prepareRecoveryRuntime(basePrisma));
  const pending = await withScopedTransaction(scope, async tx => {
    for (const name of fulfillCapabilities) await requireCapability(tx, scope, name);
    return tx.$queryRaw<Pending[]>`
      SELECT e.reservation_id AS "reservationId", e.revision AS "expectedRevision"
      FROM stock_reservation_events e
      WHERE e.tenant_id=${scope.tenantId} AND e.store_id=${scope.storeId}
        AND e.remaining>0 AND e.expires_at<=statement_timestamp()
        AND NOT EXISTS (
          SELECT FROM stock_reservation_events n
          WHERE (n.tenant_id,n.store_id,n.reservation_id)=(e.tenant_id,e.store_id,e.reservation_id)
            AND n.revision>e.revision
        )
      ORDER BY e.expires_at, e.reservation_id LIMIT 25`;
  });
  let confirmed = 0, changed = 0;
  for (const item of pending) {
    try {
      await expireReservation(scope, { ...item, action: 'EXPIRE',
        commandId: identity(scope, item), reason: 'Reservation deadline reached' });
      confirmed++;
    } catch (error) {
      if (!(error instanceof AppError) || error.errorCode !== 'RESERVATION_CONFLICT') throw error;
      changed++;
    }
  }
  // A replay can confirm the same receipt. These counts are never stock totals.
  return { inspected: pending.length, confirmed, changed };
}

if (require.main === module) {
  const { PHARMACY_WORKER_TENANT: tenantId, PHARMACY_WORKER_STORE: storeId, PHARMACY_WORKER_ACTOR: actorId } = process.env;
  const parsed = z.object({ tenantId: z.uuid(), storeId: z.uuid(), actorId: z.uuid() }).safeParse({ tenantId, storeId, actorId });
  if (!parsed.success) throw new Error('Missing explicit reservation expiry scope');
  expireDueReservations(parsed.data).then(result => {
    console.log('Reservation expiry pass', result);
    if (result.changed) process.exitCode = 2;
  }).catch(() => {
    console.error('Reservation expiry paused. Check scope, writer status and reservation replay.');
    process.exitCode = 1;
  }).finally(() => basePrisma.$disconnect());
}
