// One local projection worker per explicitly provisioned scope. No cross-tenant scan.
import { setTimeout as delay } from 'node:timers/promises';
import { assertRuntimeRole } from './platform/access/runtime-role';
import { AppError } from './lib/errors';
import { basePrisma } from './lib/prisma';
import { assertRecoveryWritesAllowed, prepareRecoveryRuntime } from './platform/recovery/runtime-hold';
import { claimReceipt, indexReceipt } from './platform/jobs/receipt-index';
import { runOcrOnce } from './platform/jobs/ocr-worker';
import { loadVisionEngine } from './platform/jobs/vision-engine';

async function run() {
  const { PHARMACY_WORKER_TENANT: tenantId, PHARMACY_WORKER_STORE: storeId, PHARMACY_WORKER_ACTOR: actorId } = process.env;
  if (!tenantId || !storeId || !actorId) throw new Error('Missing explicit worker scope');
  await assertRuntimeRole(basePrisma);
  assertRecoveryWritesAllowed(await prepareRecoveryRuntime(basePrisma));
  const queue = process.env.PHARMACY_WORKER_QUEUE ?? 'receipt-index';
  if (queue !== 'receipt-index' && queue !== 'receipt-ocr') throw new Error('Unknown worker queue');
  if (queue === 'receipt-ocr' && (process.env.PHARMACY_RECEIPT_OCR !== '1' || !process.env.PHARMACY_RECEIPT_ORIGINAL_ROOT)) {
    throw new Error('Local OCR worker disabled');
  }
  // Dedicated serial process. The API and report projection never run OCR.
  const ocr = queue === 'receipt-ocr' ? await loadVisionEngine() : undefined;
  const scope = {tenantId, storeId, actorId};
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  let failures = 0;
  const wait = async (ms: number) => {
    try { await delay(ms, undefined, {signal: stop.signal}); }
    catch (e) { if (!stop.signal.aborted) throw e; }
  };
  try {
    while (!stop.signal.aborted) {
      try {
        if (ocr) {
          if (!await runOcrOnce(scope,ocr,stop.signal)) await wait(1_000);
        } else {
          const claim = await claimReceipt(scope);
          if (claim.status === 'CLAIMED' && !stop.signal.aborted && !await indexReceipt(scope, claim.lease)) {
            console.warn('Receipt projection skipped; check the lease and original delivery');
          }
          if (claim.status === 'DEAD') console.warn('Receipt projection reached its attempt limit; inspect the scoped queue');
          if (claim.status === 'IDLE') await wait(1_000);
        }
        failures = 0;
      } catch (e) {
        if (e instanceof AppError && ([401,403].includes(e.statusCode) ||
            ['RECOVERY_HOLD','RECEIPT_WORKER_ISOLATION_UNSUPPORTED'].includes(e.errorCode))) throw e;
        // Projection and receipt are one local DB transaction. If its result is
        // uncertain, leave the lease untouched and reread durable state.
        failures = Math.min(failures + 1, 5);
        console.warn('Receipt worker unavailable; checking durable state after backoff');
        await wait(1_000 * 2 ** (failures - 1));
      }
    }
  } finally {
    process.removeListener('SIGTERM', shutdown);
    process.removeListener('SIGINT', shutdown);
  }
}
if (require.main === module) {
  run().catch(() => { console.error('Receipt worker stopped: check database, queue configuration and scoped permission'); process.exitCode=1; })
    .finally(() => basePrisma.$disconnect());
}
