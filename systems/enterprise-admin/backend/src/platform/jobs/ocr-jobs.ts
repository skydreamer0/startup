import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { AppError } from '../../lib/errors';
import type { RequestScope } from '../access/request-context';
import { withWorkerScope } from './worker-scope';
import { readReview, type Review } from './ocr-review';

type Tx = Prisma.TransactionClient;
export type OriginalKey = {draftId: string; revision: number; assetId: string};
export type Binding = OriginalKey & {sha256: string};
export type OcrLease = Readonly<Binding & {id: string; owner: string; fence: number; byteLength: number}>;
type Failure = 'TIMEOUT' | 'SOURCE_UNAVAILABLE' | 'ENGINE_FAILURE';
type Status = {
  id: string;
  state: 'READY' | 'RUNNING' | 'CANCELLING' | 'CANCELLED' | 'STALE' | 'DEAD' | 'DONE';
  fence: number;
  lastError: Failure | 'LEASE_EXPIRED' | null;
};

const missing = () => new AppError(404, 'Current receiving original or job not found');
const stale = () => new AppError(409, 'Review the current original and task status again', 'OCR_SOURCE_CHANGED');
const enabled = () => process.env.PHARMACY_RECEIPT_OCR === '1';
const transact = <T>(scope: RequestScope, work: (tx: Tx, recheck: () => Promise<void>) => Promise<T>) =>
  withWorkerScope(scope, ['read:products', 'read:receipt_originals'], work, 'ReadCommitted');

const owned = (s: RequestScope) => Prisma.sql`j.tenant_id=${s.tenantId} AND j.store_id=${s.storeId} AND j.owner_id=${s.actorId}`;
const status = Prisma.sql`j.id,j.state,j.fence,j.last_error AS "lastError"`;
const release = Prisma.sql`lease_owner=NULL,claimed_at=NULL,lease_until=NULL`;

// Acquiring a share lock on the current draft prevents an intervening Save
// until we publish. No lock is retained during recognition.
async function source(tx: Tx, s: RequestScope, key: OriginalKey) {
  const [row] = await tx.$queryRaw<{sha256:string; byteLength:number; current:boolean}[]>`
    SELECT o.sha256,o.byte_length AS "byteLength",d.revision=o.draft_revision AS current
    FROM receipt_original_revisions o JOIN receiving_drafts d
      ON (d.id,d.tenant_id,d.owner_id)=(o.draft_id,o.tenant_id,o.owner_id)
    WHERE o.tenant_id=${s.tenantId} AND o.store_id=${s.storeId} AND o.owner_id=${s.actorId}
      AND o.id=${key.assetId}::uuid AND o.draft_id=${key.draftId}::uuid AND o.draft_revision=${key.revision}
      AND o.state='READY' AND o.media_type='image/png' FOR SHARE OF d`;
  if (!row || s.tenantId !== s.storeId) throw missing();
  return row;
}

export function readOcrStatus(s: RequestScope, key: OriginalKey) {
  return transact(s, async (tx, recheck) => {
    const original = await source(tx,s,key);
    await recheck();
    if (!original.current) throw stale();
    const [job] = await tx.$queryRaw<Status[]>`SELECT ${status} FROM receipt_ocr_jobs j
      WHERE ${owned(s)} AND j.asset_id=${key.assetId}::uuid
        AND NOT EXISTS (SELECT 1 FROM receipt_ocr_jobs child WHERE child.predecessor=j.id AND child.asset_id=j.asset_id)`;
    return {enabled: enabled(), job: job ?? null};
  });
}

// The first intent has no predecessor. A deliberate retry must name the exact
// terminal job. Replaying an old request can only recover its own receipt.
export function scheduleOcr(s: RequestScope, key: Binding, predecessor: string | null) {
  return transact(s, async (tx, recheck) => {
    if (!enabled()) throw new AppError(503,'Local OCR queue disabled','OCR_DISABLED');
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([s.tenantId,s.storeId,s.actorId])}, 193))`;
    const original = await source(tx,s,key);
    await recheck();
    if (!original.current || key.sha256 !== original.sha256) throw stale();
    const [existing] = await tx.$queryRaw<Status[]>`SELECT ${status} FROM receipt_ocr_jobs j
      WHERE ${owned(s)} AND j.asset_id=${key.assetId}::uuid AND j.predecessor IS NOT DISTINCT FROM ${predecessor}::uuid`;
    if (existing) return existing;
    if (predecessor) {
      const [prior] = await tx.$queryRaw<{id:string}[]>`SELECT j.id FROM receipt_ocr_jobs j
        WHERE ${owned(s)} AND j.asset_id=${key.assetId}::uuid AND j.id=${predecessor}::uuid AND j.state IN ('CANCELLED','DEAD')`;
      if (!prior) throw stale();
    }
    const [pending] = await tx.$queryRaw<{count:number}[]>`SELECT count(*)::int FROM receipt_ocr_jobs j
      WHERE ${owned(s)} AND j.state IN ('READY','RUNNING','CANCELLING')`;
    if (pending.count >= 16) throw new AppError(429,'Local OCR queue full','OCR_BUSY');
    const [job] = await tx.$queryRaw<Status[]>`INSERT INTO receipt_ocr_jobs AS j
      (tenant_id,store_id,owner_id,asset_id,source_sha256,predecessor)
      VALUES (${s.tenantId},${s.storeId},${s.actorId},${key.assetId}::uuid,${key.sha256},${predecessor}::uuid)
      RETURNING ${status}`.catch((error: unknown) => {
      // A grant can be revoked while this INSERT waits for a database lock.
      // Do not expose the policy or retry a rejected write outside the transaction.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2010'
          && error.meta?.code === '42501') {
        throw new AppError(403, 'Permission denied');
      }
      throw error;
    });
    return job;
  });
}

export function cancelOcr(s: RequestScope, key: OriginalKey, jobId: string) {
  return transact(s, async (tx, recheck) => {
    const [job] = await tx.$queryRaw<Status[]>`SELECT ${status} FROM receipt_ocr_jobs j
      WHERE ${owned(s)} AND j.asset_id=${key.assetId}::uuid AND j.id=${jobId}::uuid FOR UPDATE`;
    if (!job) throw missing();
    await source(tx,s,key);
    await recheck();
    if (job.state === 'CANCELLED') return job;
    if (!['READY','RUNNING','CANCELLING'].includes(job.state)) throw stale();
    const [cancelled] = await tx.$queryRaw<Status[]>`UPDATE receipt_ocr_jobs j
      SET state='CANCELLED',${release}
      WHERE ${owned(s)} AND j.id=${jobId}::uuid AND (j.state='READY' OR j.lease_until<=clock_timestamp())
      RETURNING ${status}`;
    if (cancelled) return cancelled;
    if (job.state === 'CANCELLING') return job;
    const [stopping] = await tx.$queryRaw<Status[]>`UPDATE receipt_ocr_jobs j SET state='CANCELLING'
      WHERE ${owned(s)} AND j.id=${jobId}::uuid RETURNING ${status}`;
    return stopping;
  });
}

export function readOcrProposal(s: RequestScope, key: OriginalKey, jobId: string) {
  return transact(s, async (tx, recheck) => {
    const original = await source(tx,s,key);
    await recheck();
    if (!original.current) throw stale();
    const [result] = await tx.$queryRaw<{proposal:unknown}[]>`SELECT p.proposal
      FROM receipt_ocr_jobs j JOIN receipt_ocr_proposals p ON p.job_id=j.id
      WHERE ${owned(s)} AND j.id=${jobId}::uuid AND j.asset_id=${key.assetId}::uuid
        AND j.state='DONE' AND j.source_sha256=${original.sha256}`;
    if (!result) throw missing();
    return readReview(result.proposal,{...key,sha256:original.sha256});
  });
}

export async function claimOcr(s: RequestScope): Promise<OcrLease | null> {
  if (!enabled()) return null;
  try {
    return await transact(s, async (tx, recheck) => {
      const [job] = await tx.$queryRaw<(Status & Binding)[]>`
        SELECT ${status},j.asset_id AS "assetId",j.source_sha256 AS sha256,
          o.draft_id AS "draftId",o.draft_revision AS revision
        FROM receipt_ocr_jobs j JOIN receipt_original_revisions o ON o.id=j.asset_id
        WHERE ${owned(s)} AND j.state IN ('READY','RUNNING','CANCELLING')
          AND (CASE WHEN j.state='READY' THEN j.available_at ELSE j.lease_until END)<=clock_timestamp()
        ORDER BY j.available_at,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED`;
      if (!job) return null;
      const original = await source(tx,s,job);
      await recheck();
      const terminal = job.state === 'CANCELLING' ? 'CANCELLED' :
        !original.current || original.sha256 !== job.sha256 ? 'STALE' : job.fence >= 3 ? 'DEAD' : null;
      if (terminal) {
        await tx.$executeRaw`UPDATE receipt_ocr_jobs j SET state=${terminal},${release},
          last_error=CASE WHEN ${terminal}='DEAD' THEN 'LEASE_EXPIRED' ELSE last_error END
          WHERE ${owned(s)} AND j.id=${job.id}::uuid`;
        return null;
      }
      const owner = randomUUID();
      const [claim] = await tx.$queryRaw<{fence:number}[]>`UPDATE receipt_ocr_jobs j
        SET state='RUNNING',fence=fence+1,lease_owner=${owner}::uuid,claimed_at=statement_timestamp(),
          lease_until=statement_timestamp()+interval '10 seconds',
          last_error=CASE WHEN state='RUNNING' THEN 'LEASE_EXPIRED' ELSE last_error END
        WHERE ${owned(s)} AND j.id=${job.id}::uuid RETURNING fence`;
      return {id:job.id,assetId:job.assetId,draftId:job.draftId,revision:job.revision,sha256:job.sha256,
        byteLength:original.byteLength,owner,fence:claim.fence};
    });
  } catch (e) {
    // A live lease in another worker/scope won the database-wide OCR slot.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2010' && e.meta?.code === '23P01') return null;
    throw e;
  }
}

const holder = (s: RequestScope, job: OcrLease) => Prisma.sql`${owned(s)} AND j.id=${job.id}::uuid
  AND j.asset_id=${job.assetId}::uuid AND j.source_sha256=${job.sha256}
  AND j.fence=${job.fence} AND j.lease_owner=${job.owner}::uuid`;

async function withLease(s: RequestScope, job: OcrLease, settle: boolean,
  work: (tx: Tx, recheck: () => Promise<void>) => Promise<boolean>) {
  return transact(s, async (tx, recheck) => {
    const [row] = await tx.$queryRaw<{state:string}[]>`SELECT j.state FROM receipt_ocr_jobs j WHERE ${holder(s,job)} FOR UPDATE`;
    if (!row) return false;
    const original = await source(tx,s,job);
    await recheck();
    if (row.state === 'CANCELLING' || !original.current) {
      // A heartbeat must stop the child before relinquishing its CPU slot.
      if (settle) await tx.$executeRaw`UPDATE receipt_ocr_jobs j
        SET state=${row.state === 'CANCELLING' ? 'CANCELLED' : 'STALE'},${release}
        WHERE ${holder(s,job)} AND lease_until>clock_timestamp()`;
      return false;
    }
    if (!enabled()) return false;
    return work(tx,recheck);
  });
}

export function renewOcr(s: RequestScope, job: OcrLease) {
  return withLease(s,job,false,async tx => (await tx.$executeRaw`UPDATE receipt_ocr_jobs j
    SET lease_until=LEAST(claimed_at+interval '30 seconds',clock_timestamp()+interval '10 seconds')
    WHERE ${holder(s,job)} AND state='RUNNING' AND lease_until>clock_timestamp()`) === 1);
}

export function failOcr(s: RequestScope, job: OcrLease, code: Failure) {
  return withLease(s,job,true,async tx => (await tx.$executeRaw`UPDATE receipt_ocr_jobs j
    SET state=CASE WHEN fence>=3 THEN 'DEAD' ELSE 'READY' END,${release},last_error=${code},
      available_at=clock_timestamp()+interval '1 second'*(1<<fence)
    WHERE ${holder(s,job)} AND state='RUNNING' AND lease_until>clock_timestamp()`) === 1);
}

export async function publishOcr(s: RequestScope, job: OcrLease, raw: Review, binarySha256: string) {
  const proposal = readReview(raw,job);
  const lost = new Error('OCR lease no longer current');
  try {
    return await withLease(s,job,true,async (tx,recheck) => {
      const [active] = await tx.$queryRaw<{id:string}[]>`SELECT j.id FROM receipt_ocr_jobs j
        WHERE ${holder(s,job)} AND state='RUNNING' AND lease_until>clock_timestamp()`;
      if (!active) return false;
      await tx.$executeRaw`INSERT INTO receipt_ocr_proposals (job_id,binary_sha256,proposal)
        VALUES (${job.id}::uuid,${binarySha256},${JSON.stringify(proposal)}::jsonb)`;
      await recheck();
      const n = await tx.$executeRaw`UPDATE receipt_ocr_jobs j SET state='DONE',${release},last_error=NULL
        WHERE ${holder(s,job)} AND state='RUNNING' AND lease_until>clock_timestamp()`;
      if (n !== 1) throw lost; // Roll back even the insert if publication waited too long.
      return true;
    });
  } catch (error) {
    if (error === lost) return false;
    throw error;
  }
}
