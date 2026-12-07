import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { Prisma, PrismaClient } from '@prisma/client';
import { LocalOriginalStore } from '../src/platform/storage/local-original-store';
import { grantFixtureRole } from '../src/__tests__/helpers/live-role-fixture';
import { applyDatabaseScope } from '../src/platform/access/scoped-db';
import { assertRuntimeRole } from '../src/platform/access/runtime-role';

// Public dummy PNG bytes, generated fixture only, not a scanned file.
const fakePng=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+V4x8AAAAASUVORK5CYII=','base64');
const databaseRejection=(code:string, detail:string)=>(error:unknown)=>
 error instanceof Prisma.PrismaClientKnownRequestError && error.code==='P2010' &&
 error.meta?.code===code && String(error.meta?.message).includes(detail);
async function main() {
 const runtimeUrl=new URL(process.env.DATABASE_URL!);
 const ownerUrl=new URL(process.env.AR14_TEST_OWNER!);
 assert.equal(runtimeUrl.hostname,'127.0.0.1');
 assert.equal(runtimeUrl.pathname,'/ar14_ready');
 assert.equal(runtimeUrl.username,'ar14_runtime');
 assert.equal(ownerUrl.host,runtimeUrl.host);
 assert.equal(ownerUrl.pathname,runtimeUrl.pathname);
 const owner=new PrismaClient({datasourceUrl:ownerUrl.href});
 let server:Server|undefined;
 const {basePrisma}=await import('../src/lib/prisma');
 try {
  const [owned]=await owner.$queryRaw<{data_directory:string}[]>`SHOW data_directory`;
  assert.equal(owned.data_directory,process.env.AR14_TEST_OWNED);
  await assertRuntimeRole(basePrisma);
  const [baselineIso]=await basePrisma.$queryRaw<{transaction_isolation:string}[]>`SHOW transaction_isolation`;
  assert.equal(baselineIso.transaction_isolation,'repeatable read');
  const {createApp}=await import('../src/app');
  const {signAccessToken}=await import('../src/lib/jwt');
  const {prepareRecoveryRuntime}=await import('../src/platform/recovery/runtime-hold');
  const app=createApp(await prepareRecoveryRuntime(basePrisma,{}));
  const express=(await import('express')).default;
  const fixtureUi=express();
  if(process.env.AR14_CHROME){
    const {resolve}=await import('node:path'),dist=resolve('../admin-ui/dist');
    fixtureUi.use('/assets',express.static(resolve(dist,'assets')));
    fixtureUi.get('/receiving',(_req,res)=>res.sendFile(resolve(dist,'index.html')));
  }
  server=fixtureUi.use(app).listen(0,'127.0.0.1');
  await once(server,'listening');
  const address=server.address();
  assert.ok(address && typeof address!=='string' && address.address==='127.0.0.1');

  const grants=['read:products','create:products','read:receipt_originals'];
  const a=await owner.tenant.create({data:{name:'Synthetic A',slug:'ar14-a',plan:'pro'}});
  const b=await owner.tenant.create({data:{name:'Synthetic B',slug:'ar14-b',plan:'pro'}});
  async function actor(tenantId:string,name:string,permissions=grants) {
   const user=await owner.user.create({data:{tenantId,fullName:name,email:name+'@example.invalid',passwordHash:'not-used'}});
   await grantFixtureRole(owner,tenantId,user.id,permissions);
   return {id:user.id, tenantId, token:signAccessToken({userId:user.id,tenantId,email:user.email})};
  }
  const submitter=await actor(a.id,'reader'), coworker=await actor(a.id,'other'), foreign=await actor(b.id,'foreign');
  const ordinary=await actor(a.id,'product-reader',['read:products']);
  const http=(path:string,token:string,init:RequestInit={})=>fetch(`http://127.0.0.1:${address.port}/api/v1/admin/receiving-drafts${path}`,{
   ...init,headers:{authorization:'Bearer '+token,...init.headers},signal:AbortSignal.timeout(5_000),
  });
  const draftId=randomUUID(), otherDraftId=randomUUID(), emptyLine={id:randomUUID(),reviewed:false,fields:{
    productId:'',baseUnit:'',batchNumber:'',expiryDate:'',quantity:'',note:'',
  }};
  for(const [id,expectedRevision] of [[draftId,0],[draftId,1],[otherDraftId,0]] as const) {
    const saved=await http('/'+id,submitter.token,{method:'PUT',headers:{'content-type':'application/json'},
      body:JSON.stringify({expectedRevision,payload:{title:'Synthetic draft',lines:process.env.AR14_RUN_VISION==='yes'?[emptyLine]:[]}})});
    assert.equal(saved.status,200,await saved.text());
  }
  const store=await LocalOriginalStore.open(process.env.PHARMACY_RECEIPT_ORIGINAL_ROOT!,8*1024*1024);
  const readyId=randomUUID(), stagedId=randomUUID(), missingBlobId=randomUUID();
  const put=(revisionId:string)=>store.put({tenantId:a.id,storeId:a.id,revisionId},fakePng);
  const digest=await put(readyId);
  await put(stagedId); // file durable is not a READY record
  const linkRow=(id:string, state:'READY'|'STAGED', tenant=a.id, storeId=a.id, actorId=submitter.id, revision=1)=>
    owner.$executeRaw`INSERT INTO receipt_original_revisions (id,tenant_id,store_id,owner_id,draft_id,draft_revision,state,sha256,byte_length,media_type,ready_at)
      VALUES (${id}::uuid,${tenant},${storeId},${actorId},${draftId}::uuid,${revision},${state},${digest.sha256},${digest.byteLength},
      'image/png',CASE WHEN ${state}='READY' THEN CURRENT_TIMESTAMP END)`;
  await linkRow(readyId,'READY');
  await linkRow(stagedId,'STAGED');
  await linkRow(missingBlobId,'READY');
  const secondary=await owner.store.create({data:{tenantId:a.id,code:'SYN-SECONDARY',name:'Synthetic secondary'}});
  await assert.rejects(linkRow(randomUUID(),'READY',a.id,secondary.id),databaseRejection('23514','receipt_original_primary_store'));
  await assert.rejects(linkRow(randomUUID(),'READY',b.id,b.id,foreign.id),databaseRejection('23503','receipt_original_draft_owner'));
  await assert.rejects(linkRow(randomUUID(),'READY',a.id,a.id,submitter.id,9),databaseRejection('23503','receipt_original_draft_snapshot'));
  const url=(assetId:string,which=draftId,revision=1)=>`/${which}/history/${revision}/originals/${assetId}`;
  const result=await http(url(readyId),submitter.token);
  assert.equal(result.status,200);
  assert.equal(result.headers.get('cache-control'),'no-store');
  assert.equal(result.headers.get('content-type'),'application/octet-stream');
  assert.equal(result.headers.get('x-content-type-options'),'nosniff');
  assert.equal(result.headers.get('content-disposition'),'attachment; filename="receipt-original.bin"');
  assert.deepEqual(Buffer.from(await result.arrayBuffer()),fakePng);

  const unknownBody=JSON.parse(await (await http(url(randomUUID()),submitter.token)).text());
  for(const [path,jwt] of [
    [url(stagedId),submitter.token],[url(readyId,otherDraftId),submitter.token],[url(readyId,draftId,2),submitter.token],
    [url(readyId),coworker.token],[url(readyId),foreign.token],[url(randomUUID()),submitter.token],
  ]) {
   const denied=await http(path,jwt);
   assert.equal(denied.status,404);
   assert.deepEqual(await denied.json(),unknownBody);
  }
  assert.equal((await http(url(readyId),ordinary.token)).status,403);
  // Existing authentication rejects an untrusted store selector before the resource handler.
  assert.equal((await http(url(readyId),submitter.token,{headers:{'x-store-id':secondary.id}})).status,403);
  const unable=await http(url(missingBlobId),submitter.token);
  assert.equal(unable.status,503);
  assert.equal((await unable.json()).error.code,'ORIGINAL_STORE_UNAVAILABLE');

  const scopedAs=(reader:typeof submitter)=>basePrisma.$transaction(async tx=>{
    await applyDatabaseScope(tx,{tenantId:reader.tenantId,storeId:reader.tenantId,actorId:reader.id});
    return tx.$queryRaw<{id:string}[]>`SELECT id FROM receipt_original_revisions ORDER BY id`;
  });
  assert.deepEqual((await scopedAs(submitter)).map(row=>row.id).sort(),[readyId,missingBlobId].sort());
  assert.deepEqual(await scopedAs(coworker),[]);
  await assert.rejects(basePrisma.$executeRaw`UPDATE receipt_original_revisions SET sha256=sha256 WHERE false`,
    databaseRejection('42501','permission denied'));
  const member=await owner.storeMembership.findFirstOrThrow({where:{tenantId:a.id,storeId:a.id,userId:submitter.id}});
  await owner.storeMembership.update({where:{id:member.id},data:{revokedAt:new Date()}});
  assert.equal((await http(url(readyId),submitter.token)).status,403);
  assert.equal((await http(url(stagedId),submitter.token)).status,403);
  assert.deepEqual(await scopedAs(submitter),[]);
  await owner.storeMembership.update({where:{id:member.id},data:{revokedAt:null}});
  // An unchanged signed token cannot authorize reading after a live role grant is removed.
  const originalPermission=await owner.rolePermission.findFirstOrThrow({where:{
    role:{userRoles:{some:{userId:submitter.id}}}, permission:{action:'read',resource:'receipt_originals'},
  },select:{roleId:true,permissionId:true}});
  await owner.rolePermission.delete({where:{roleId_permissionId:originalPermission}});
  for(const id of [readyId, stagedId, randomUUID()]) assert.equal((await http(url(id),submitter.token)).status,403);
  await owner.rolePermission.create({data:originalPermission});
  assert.equal((await http(url(stagedId),submitter.token)).status,404);
  assert.deepEqual(Buffer.from(await (await http(url(readyId),submitter.token)).arrayBuffer()),fakePng);

  const {originalUploadProof}=await import('./original-upload-fixture');
  await originalUploadProof(owner,http,submitter,coworker,foreign,draftId,'http://127.0.0.1:'+address.port);
  if(process.env.AR14_RUN_VISION==='yes'){
    const {macVisionReviewProof}=await import('./original-ocr-browser');
    await macVisionReviewProof(owner,'http://127.0.0.1:'+address.port,submitter.token,draftId);
  }
  const before=await owner.$queryRaw`SELECT id,state,sha256,ready_at FROM receipt_original_revisions ORDER BY id`;
  const generation=randomBytes(32).toString('hex');
  await owner.$executeRawUnsafe("COMMENT ON DATABASE ar14_ready IS 'pharmacy-recovery-hold:v1:"+generation+"'");
  const hold=await http(url(readyId),submitter.token);
  assert.equal(hold.status,503);
  assert.equal((await hold.json()).error.code,'RECOVERY_HOLD');
  // Just like exact #270 downloads, listing/upload is not a HOLD receipt grant.
  assert.equal((await http('/'+draftId+'/history/2/originals',submitter.token)).status,503);
  assert.deepEqual(await owner.$queryRaw`SELECT id,state,sha256,ready_at FROM receipt_original_revisions ORDER BY id`,before);
  assert.equal(await owner.receiptDelivery.count(),0);
  assert.equal(await owner.inventoryTransaction.count(),0);
  console.log('PASS real draft HTTP saves and original download with active membership/permission, exact draft revision, byte SHA and safe response');
  console.log('PASS non-enumerating cross-tenant/owner/wrong revision/STAGED/unknown 404; store/auth revoke denied; missing file and marked DB 503, runtime DML denied');
 } finally {
  if (server) { server.closeAllConnections(); await new Promise<void>(resolve=>server!.close(()=>resolve())); }
  await Promise.all([basePrisma.$disconnect(),owner.$disconnect()]);
 }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
