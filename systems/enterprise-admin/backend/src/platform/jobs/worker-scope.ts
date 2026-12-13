import type { Prisma } from '@prisma/client';
import { AppError } from '../../lib/errors';
import { requireCapability } from '../access/capabilities';
import type { RequestScope } from '../access/request-context';
import { withScopedTransaction } from '../access/scoped-db';
import { assertDatabaseWriteOpen } from '../recovery/runtime-hold';

// The recovery owner locks this *same* relation ACCESS EXCLUSIVE before
// stamping a hold. Every writer needs a fresh snapshot after a lock wait.
// No worker may keep a database transaction open across file/device I/O.
export function withWorkerScope<T>(
  scope: RequestScope,
  capabilities: readonly [string, ...string[]],
  work: (tx: Prisma.TransactionClient, recheck: () => Promise<void>) => Promise<T>,
  isolation?: 'ReadCommitted',
) {
  return withScopedTransaction(scope, async tx => {
    await tx.$executeRaw`LOCK TABLE public.receipt_posted_events IN ACCESS SHARE MODE`;
    const [row] = await tx.$queryRaw<{ freshSnapshot: boolean }[]>`
      SELECT current_setting('transaction_isolation') = 'read committed' AS "freshSnapshot"`;
    if (row?.freshSnapshot !== true) {
      throw new AppError(503, '無法驗證收據背景作業的寫入狀態。', 'RECEIPT_WORKER_ISOLATION_UNSUPPORTED');
    }
    const recheck = async () => {
      await assertDatabaseWriteOpen(tx);
      for (const capability of capabilities) await requireCapability(tx, scope, capability);
    };
    await recheck();
    const result = await work(tx, recheck);
    // Even a SKIP LOCKED claim can wait on a table lock. Recheck after
    // the last database operation, before any lease or private result escapes.
    await recheck();
    return result;
  }, isolation);
}
