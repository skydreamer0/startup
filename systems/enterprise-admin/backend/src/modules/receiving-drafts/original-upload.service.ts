import {createHash} from 'node:crypto';
import type {IncomingMessage} from 'node:http';
import type {Prisma} from '@prisma/client';
import {AppError} from '../../lib/errors';
import {requireCapability} from '../../platform/access/capabilities';
import {withScopedTransaction} from '../../platform/access/scoped-db';
import {requireRequestScope, type RequestScope} from '../../platform/access/request-context';
import {assertDatabaseWriteOpen} from '../../platform/recovery/runtime-hold';
import {LocalOriginalStore} from '../../platform/storage/local-original-store';
import {maxOriginalBytes, originalHeaders, readOriginalBody, UploadSlots, validateOriginalPng} from './original-upload-input';

const slots=new UploadSlots();
const missing=()=>new AppError(404,'Receiving original not found');
const conflict=()=>new AppError(409,'Original identity already used','ORIGINAL_ID_CONFLICT');
const unavailable=()=>new AppError(503,'Receiving original storage unavailable','ORIGINAL_STORE_UNAVAILABLE');
type Meta=ReturnType<typeof originalHeaders>;
type Original=Meta & {id:string;state:'STAGED'|'READY'};
type Key={draftId:string; revision:number; assetId:string};
async function authorize(tx:Prisma.TransactionClient,s:RequestScope,k:Omit<Key,'assetId'>,perm:string){
  if(s.storeId!==s.tenantId) throw missing();
  await assertDatabaseWriteOpen(tx);
  await requireCapability(tx,s,'read:products');
  await requireCapability(tx,s,perm);
  const valid=await tx.receivingDraftRevision.findFirst({where:{draftId:k.draftId,revision:k.revision,tenantId:s.tenantId,ownerId:s.actorId},select:{revision:true}});
  if(!valid) throw missing();
}
async function existing(tx:Prisma.TransactionClient,s:RequestScope,k:Key,m:Meta){
  const [row]=await tx.$queryRaw<Original[]>`SELECT id,state,sha256,byte_length AS "byteLength",media_type AS "mediaType" FROM receipt_original_revisions
   WHERE id=${k.assetId}::uuid AND draft_id=${k.draftId}::uuid AND draft_revision=${k.revision}
   AND tenant_id=${s.tenantId} AND store_id=${s.storeId} AND owner_id=${s.actorId}`;
  if(row&&(row.sha256!==m.sha256||row.byteLength!==m.byteLength||row.mediaType!==m.mediaType)) throw conflict();
  return row;
}
export async function listReceivingOriginals(draftId:string,revision:number){
  const s=requireRequestScope();
  return withScopedTransaction(s,async tx=>{
    await authorize(tx,s,{draftId,revision},'read:receipt_originals');
    return tx.$queryRaw<{id:string;mediaType:string;byteLength:number;readyAt:Date}[]>`SELECT id,media_type AS "mediaType",byte_length AS "byteLength",ready_at AS "readyAt" FROM receipt_original_revisions
      WHERE draft_id=${draftId}::uuid AND draft_revision=${revision} AND tenant_id=${s.tenantId} AND store_id=${s.storeId} AND owner_id=${s.actorId} AND state='READY' ORDER BY created_at DESC,id LIMIT 100`;
  });
}
export async function uploadReceivingOriginal(req:IncomingMessage,k:Key){
  const s=requireRequestScope(),m=originalHeaders(req);
  const check=(tx:Prisma.TransactionClient)=>authorize(tx,s,k,'upload:receipt_originals');
  // No file access, image buffer, or metadata reservation before scope validation.
  await withScopedTransaction(s,check);
  const release=slots.enter();
  try {
    const root=process.env.PHARMACY_RECEIPT_ORIGINAL_ROOT;
    if(!root) throw unavailable();
    const store=await LocalOriginalStore.open(root,maxOriginalBytes).catch(()=>{throw unavailable();});
    const bytes=await readOriginalBody(req,m.byteLength);
    if(createHash('sha256').update(bytes).digest('hex')!==m.sha256) throw new AppError(422,'Original digest mismatch','ORIGINAL_INVALID');
    await validateOriginalPng(bytes);
    const transact=<T>(fn:(tx:Prisma.TransactionClient)=>Promise<T>)=>withScopedTransaction(s,async tx=>{
      await tx.$executeRaw`SET LOCAL lock_timeout='1500ms'`;
      // Must acquire before the live permission check: backup SHARE and concurrent
      // submissions may block us. No database transaction spans file I/O.
      await tx.$executeRaw`UPDATE receipt_original_revisions SET state=state WHERE false`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${k.assetId},43))`;
      await check(tx);
      return fn(tx);
    // READ COMMITTED is intentional. Applying scope is itself a SELECT; at
    // REPEATABLE READ that would pin permission/hold state before any lock wait.
    },'ReadCommitted');
    const prior=await transact(async tx=>{
      const row=await existing(tx,s,k,m);
      if(row) return row;
      const count=await tx.$executeRaw`INSERT INTO receipt_original_revisions(id,tenant_id,store_id,owner_id,draft_id,draft_revision,sha256,byte_length,media_type)
        VALUES(${k.assetId}::uuid,${s.tenantId},${s.storeId},${s.actorId},${k.draftId}::uuid,${k.revision},${m.sha256},${m.byteLength},${m.mediaType}) ON CONFLICT (id) DO NOTHING`;
      if(count!==1) throw conflict();
      return {id:k.assetId,state:'STAGED',...m};
    });
    const ref={tenantId:s.tenantId,storeId:s.storeId,revisionId:k.assetId};
    try {
      if(prior.state==='READY') await store.read(ref,m); // replay must not repair a missing READY object
      else {
        const stored=await store.put(ref,bytes);
        if(stored.sha256!==m.sha256||stored.byteLength!==m.byteLength) throw unavailable();
      }
    } catch {throw unavailable();}
    return await transact(async tx=>{
      const row=await existing(tx,s,k,m);
      if(!row) throw missing();
      if(row.state==='STAGED'){
        const n=await tx.$executeRaw`UPDATE receipt_original_revisions SET state='READY',ready_at=current_timestamp
          WHERE id=${k.assetId}::uuid AND tenant_id=${s.tenantId} AND store_id=${s.storeId} AND owner_id=${s.actorId}
          AND draft_id=${k.draftId}::uuid AND draft_revision=${k.revision} AND sha256=${m.sha256} AND byte_length=${m.byteLength} AND media_type=${m.mediaType} AND state='STAGED'`;
        if(n!==1) throw conflict();
      }
      return {id:k.assetId,state:'READY',...m};
    });
  } finally {release();}
}
