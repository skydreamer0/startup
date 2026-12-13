import { setTimeout as delay } from 'node:timers/promises';
import type { RequestScope } from '../access/request-context';
import { LocalOriginalStore } from '../storage/local-original-store';
import { claimOcr, failOcr, renewOcr, publishOcr, type OcrLease } from './ocr-jobs';
import type { LocalOcr } from './vision-engine';

export async function runOcrOnce(s: RequestScope, engine: LocalOcr, stop: AbortSignal) {
  if (stop.aborted) return false;
  const job = await claimOcr(s);
  if (!job) return false;
  await runOcr(s,job,engine,stop);
  return true;
}

// A failed grant or lease check interrupts the child. Gate result publication
// again in PostgreSQL: JS timers and SIGKILL alone cannot fence a late writer.
export async function runOcr(s: RequestScope, job: OcrLease, engine: LocalOcr, stop: AbortSignal, timeoutMs=20_000) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>20_000) throw new RangeError('Invalid OCR timeout');
  const timeout = AbortSignal.timeout(timeoutMs);
  const lost = new AbortController();
  const signal = AbortSignal.any([stop,timeout,lost.signal]);
  let phase:'SOURCE_UNAVAILABLE'|'ENGINE_FAILURE' = 'SOURCE_UNAVAILABLE';
  let heartbeat:Promise<void> | undefined;
  try {
    signal.throwIfAborted();
    const root = process.env.PHARMACY_RECEIPT_ORIGINAL_ROOT;
    if (!root) throw new Error('Original store unavailable');
    const store = await LocalOriginalStore.open(root,8*1024*1024);
    const bytes = await store.read({tenantId:s.tenantId,storeId:s.storeId,revisionId:job.assetId},job);
    if (!(await renewOcr(s,job))) lost.abort();
    signal.throwIfAborted();
    phase = 'ENGINE_FAILURE';
    heartbeat = (async () => {
      while (!signal.aborted) {
        await delay(2_000,undefined,{signal});
        if (!(await renewOcr(s,job))) lost.abort();
      }
    })().catch(()=>lost.abort());
    const proposal = await engine.recognize(bytes,job,signal);
    signal.throwIfAborted();
    await publishOcr(s,job,proposal,engine.binarySha256);
  } catch {
    // If the publication committed but the reply was lost, its lease is no
    // longer valid. A clean shutdown leaves a recoverable lease for restart.
    if (!stop.aborted) await failOcr(s,job,timeout.aborted?'TIMEOUT':phase);
  } finally {
    lost.abort();
    await heartbeat;
  }
}
