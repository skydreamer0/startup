import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pgTools, capture, restoreHeld } from './ready-snapshot.mjs';
import { isolated } from './owned-postgres-test.mjs';
import { inspectRestoredCommand } from './check-restore-evidence.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex');
const [bin,sha]=process.argv.slice(2);
assert.match(sha??'',/^[a-f0-9]{40}$/);
const report=await isolated(bin,async({base,cluster,backend})=>{
 const [src,restore,corrupt]=await Promise.all(['source','target','omitted'].map(k=>cluster(k)));
 const db='src',dst='ph_restore_fixture',owner='fixture_owner';
 await src.create(db);
 const migrationRoot=join(backend,'prisma'),old=join(base,'old');
 await mkdir(join(old,'migrations'),{recursive:true,mode:0o700});
 await copyFile(join(migrationRoot,'schema.prisma'),join(old,'schema.prisma'));
 const ordered=(await readdir(join(migrationRoot,'migrations'),{withFileTypes:true})).filter(d=>d.isDirectory()).map(d=>d.name).sort();
 await copyFile(join(migrationRoot,'migrations','migration_lock.toml'),join(old,'migrations','migration_lock.toml'));
 for (const m of ordered.slice(0,-1)) await cp(join(migrationRoot,'migrations',m),join(old,'migrations',m),{recursive:true});
 await src.migrate(db,join(old,'schema.prisma'));
 const t=randomUUID(),u=randomUUID(),draft=randomUUID(),a=randomUUID(),b=randomUUID();
 await src.sql(db,`INSERT INTO tenants(id,name,slug) VALUES('${t}','Synthetic','ready-fixture');
 INSERT INTO users(id,tenant_id,email,password_hash,full_name,updated_at) VALUES('${u}','${t}','fixture@example.test','unused','Synthetic',now());
 INSERT INTO receiving_drafts(id,tenant_id,owner_id,title,revision,payload,updated_at) VALUES('${draft}','${t}','${u}','Test',1,'{}',now());
 INSERT INTO receiving_draft_revisions(draft_id,tenant_id,owner_id,revision,payload) VALUES('${draft}','${t}','${u}',1,'{}');
 INSERT INTO checkout_commands(id,tenant_id,store_id,kind,command_id,payload_hash,status) VALUES('${randomUUID()}','${t}','${t}','POS_CHECKOUT','in-doubt','${'a'.repeat(64)}','PENDING')`);
 await src.migrate(db);
 assert.equal(await src.sql(db,`SELECT count(*) FROM receiving_drafts WHERE id='${draft}'`),'1');
 const originalRoot=join(base,'objects'),bundle=join(base,'bundle');
 await mkdir(originalRoot,{mode:0o700});
 const filename=id=>hash(JSON.stringify(['original.v1',t,t,id]))+'.original';
 const bytesA=Buffer.from('isolated synthetic original A'),bytesB=Buffer.from('isolated synthetic original B');
 for(const [id,bytes,state] of [[a,bytesA,'READY'],[b,bytesB,'STAGED']]) {
   await writeFile(join(originalRoot,filename(id)),bytes,{mode:0o600,flag:'wx'});
   await src.sql(db,`INSERT INTO receipt_original_revisions (id, tenant_id, store_id, owner_id, draft_id, draft_revision, state, sha256, byte_length, media_type,ready_at)
       VALUES('${id}','${t}','${t}','${u}','${draft}',1,'${state}','${hash(bytes)}',${bytes.length},'image/png',${state==='READY'?'now()':'NULL'})`);
 }
 const srcPg=pgTools(bin,src.s,owner);
 let racer,locked=false;
 const receipt=await capture({pg:srcPg,db,originals:originalRoot,out:bundle,sourceSha:sha,onPinned:async()=>{
   racer=src.sql(db,`SET application_name='rc1_publish_b';
     SET lock_timeout='15s'; UPDATE receipt_original_revisions SET state='READY',ready_at=now() WHERE id='${b}'`);
   racer.catch(()=>{});
   const deadline=performance.now()+12000;
   while(performance.now()<deadline && !locked) {
     locked=await src.sql(db,`SELECT EXISTS (SELECT FROM pg_stat_activity a JOIN pg_locks k ON a.pid=k.pid
       WHERE a.application_name='rc1_publish_b' AND k.locktype='relation' AND k.mode='RowExclusiveLock'
         AND NOT k.granted AND k.relation='public.receipt_original_revisions'::regclass AND cardinality(pg_blocking_pids(a.pid))>0)`)==='t';
   }
   assert.ok(locked,'A concurrent publication was not demonstrably waiting on the captured relation');
 }});
 await racer;
 assert.equal(receipt.readyOriginals,1); assert.equal(await src.sql(db,"SELECT count(*) FROM receipt_original_revisions WHERE state='READY'"),'2');
 const restoreArgs={pg:pgTools(bin,restore.s,owner),db:dst,bundle,originals:join(base,'restored-originals'),sourceSha:sha,manifestSha256:receipt.manifestSha256};
 await assert.rejects(restoreHeld({...restoreArgs,manifestSha256:'a'.repeat(64)}),/Untrusted manifest/);
 const result=await restoreHeld(restoreArgs);
 assert.equal(result.mode,'RECOVERY_HOLD');assert.equal(result.readyOriginals,1);
 assert.deepEqual(await readFile(join(restoreArgs.originals,filename(a))),bytesA);
 assert.deepEqual(await readdir(restoreArgs.originals),[filename(a)]);
 assert.equal(await restore.sql(dst,`SELECT state FROM receipt_original_revisions WHERE id='${b}'`),'STAGED');
 const fact=JSON.parse(await restore.sql(dst,`SELECT json_build_object('tenantId',tenant_id,'storeId',store_id,'kind',kind,'commandId',command_id,
   'payloadHash',payload_hash,'status',status,'result',result) FROM checkout_commands WHERE command_id='in-doubt'`));
 assert.equal(inspectRestoredCommand({tenantId:t,storeId:t,kind:'POS_CHECKOUT',commandId:'in-doubt',payloadHash:'a'.repeat(64)},fact),'RECONCILE_REQUIRED');
 await assert.rejects(restoreHeld(restoreArgs),/unused isolated/);
 const broken=join(base,'missing');
 await cp(bundle,broken,{recursive:true});
 const m=JSON.parse(await readFile(join(broken,'manifest.json'),'utf8'));m.files=m.files.filter(x=>x.kind==='database');
 await rm(join(broken,'originals',filename(a)));
 const mBytes=Buffer.from(JSON.stringify(m)+'\n');await writeFile(join(broken,'manifest.json'),mBytes);
 // Deliberately give a valid independent digest of the internally incomplete bundle:
 // restored DB inventory, NOT stale external checksum, must reject its missing READY original.
 await assert.rejects(restoreHeld({...restoreArgs,pg:pgTools(bin,corrupt.s,owner),originals:join(base,'rejected-originals'),
   bundle:broken,manifestSha256:hash(mBytes)}),/missing, duplicate or mismatched snapshot asset reference/);
 assert.equal(await corrupt.sql(dst,"SELECT starts_with(shobj_description(oid,'pg_database'),'pharmacy-recovery-hold:v1:') FROM pg_database WHERE datname=current_database()"),'t');
 return {status:'PASS',fixtureSource:sha,postgres:await src.sql(db,'SHOW server_version'),previousMigrationUpgraded:true,migrations:ordered.length,
   observedBlockedPublisher:locked,snapshotReady:1,postSnapshotReady:2,restoredB:'STAGED',originalBytesRestored:true,
   incompleteManifestAndMissingFileRejected:true,failedRestoreStillHeld:true,pendingCommand:'RECONCILE_REQUIRED',existingTargetRefused:true};
});
console.log(JSON.stringify({...report,ownedClustersRemoved:3}));
