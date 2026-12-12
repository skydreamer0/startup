// Owner-side offline maintenance. Never accepts a database URL, remote host or a replacement target.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, constants } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { isAbsolute, join, basename, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkRestoreEvidence } from './check-restore-evidence.mjs';
import { verifyManifest } from './verify-manifest.mjs';
import { originalName, privateDir, issueAuditSeal } from './original-inventory.mjs';

const exec = promisify(execFile);
const hash = (b) => createHash('sha256').update(b).digest('hex');
const check = (ok, message) => { if (!ok) throw new Error(message); };
const migrations = fileURLToPath(new URL('../../backend/prisma/migrations/', import.meta.url));
const quotedDb = (s) => { check(/^[a-z][a-z0-9_]{0,62}$/.test(s),'Unsafe database or role name'); return s; };
const hex = (str,n) => typeof str === 'string' && str.length === n && /^[a-f0-9]+$/.test(str);
export function pgTools(bin,socket,role,port='5432') {
  check(isAbsolute(bin) && isAbsolute(socket) && /^[1-9][0-9]{0,4}$/.test(port) && +port<=65535, 'Use local PostgreSQL binaries and socket');
  quotedDb(role);
  // No inherited PGOPTIONS, remote service name, DSN or password. Local socket authentication only.
  const env = {PATH:process.env.PATH, HOME:process.env.HOME, LC_ALL:'C', PGCONNECT_TIMEOUT:'5', PGPASSFILE:'/dev/null'};
  const args = ['--no-password','-h',socket,'-p',port,'-U',role];
  const run = async(tool,opts,timeout=300000) => (await exec(join(bin,tool),[...args,...opts],{
    env,timeout,encoding:'utf8',maxBuffer:32*1024*1024})).stdout.trim();
  const psqlArgs = (db) => ['-XqAt','-v','ON_ERROR_STOP=1','-d',quotedDb(db)];
  return {bin,socket,role,port,run, sql:(db,q)=>run('psql',[...psqlArgs(db),'-c',q]),
    fenceProcess:(db)=>spawn(join(bin,'psql'),[...args,...psqlArgs(db)],{env,stdio:['pipe','pipe','pipe']})};
}

export async function schemaKey(pg,db,prefix='') {
  const local=[];
  for (const item of (await readdir(migrations,{withFileTypes:true})).filter(x=>x.isDirectory()).sort((a,b)=>a.name<b.name?-1:1)) {
    local.push([item.name,hash(await readFile(join(migrations,item.name,'migration.sql')))]);
  }
  const actual=JSON.parse(await pg.sql(db,prefix+`SELECT coalesce(json_agg(json_build_array(migration_name,checksum)
    ORDER BY migration_name COLLATE "C"),'[]') FROM public._prisma_migrations WHERE rolled_back_at IS NULL AND finished_at IS NOT NULL`));
  check(await pg.sql(db,prefix+'SELECT count(*) FROM public._prisma_migrations WHERE rolled_back_at IS NULL AND finished_at IS NULL')==='0',
    'Incomplete database migration');
  check(local.length && JSON.stringify(actual)===JSON.stringify(local),'Database migration set/checksums differ from this checkout');
  return hash(JSON.stringify(local));
}

async function ready(pg,db,prefix='') {
  // row_security=off is fail-closed: a role that would only see part of FORCE RLS raises an error.
  const rows=JSON.parse(await pg.sql(db,prefix+`SET LOCAL row_security=off; SELECT coalesce(json_agg(json_build_array(
    tenant_id,store_id,id::text,sha256,byte_length) ORDER BY id),'[]') FROM public.receipt_original_revisions WHERE state='READY'`));
  return rows.map(([tenantId,storeId,id,sha256,bytes])=>{
    check(typeof tenantId==='string' && tenantId.length && typeof storeId==='string' && storeId.length
      && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(id) && hex(sha256,64)
      && Number.isInteger(bytes) && bytes>0 && bytes<=8388608,'Invalid restored original metadata');
    return {tenantId,path:'originals/'+originalName(tenantId,storeId,id),sha256,bytes};
  });
}
async function sync(path,directory=false) {
  const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|(directory?constants.O_DIRECTORY:0));
  try {await f.sync();} finally {await f.close();}
}
async function fileHash(path) {
  const digest=createHash('sha256'); let bytes=0;
  for await(const b of createReadStream(path)) { digest.update(b); bytes+=b.length; }
  return {sha256:digest.digest('hex'),bytes};
}
async function copyOriginal(from,to,ref) {
  const source=await open(join(from,basename(ref.path)),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const st=await source.stat(); check(st.isFile() && st.size===ref.bytes,'Original size mismatch');
    const bytes=Buffer.alloc(ref.bytes); let offset=0;
    while (offset<bytes.length) { const n=(await source.read(bytes,offset,bytes.length-offset,null)).bytesRead;
      check(n>0,'Original truncated'); offset+=n; }
    check((await source.read(Buffer.alloc(1))).bytesRead===0 && hash(bytes)===ref.sha256,'Original digest mismatch');
    await writeFile(join(to,basename(ref.path)),bytes,{flag:'wx',mode:0o600,flush:true});
  } finally { await source.close(); }
}
async function withSnapshot(pg,db,fn) {
  const child=pg.fenceProcess(db);
  child.stdin.on('error',()=>{}); child.stderr.resume();
  const closed = new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
  closed.catch(()=>{});
  const lines=createInterface({input:child.stdout});
  const timeout=setTimeout(()=>child.kill(),600000); timeout.unref();
  try {
    // SHARE drains old publishers and blocks new READY transitions, but is compatible with pg_dump ACCESS SHARE.
    // All other PostgreSQL tables including command receipts and outbox come from the same MVCC snapshot.
    child.stdin.write(`BEGIN ISOLATION LEVEL REPEATABLE READ; SET LOCAL lock_timeout='10s';
      SET LOCAL idle_in_transaction_session_timeout='10min';
      LOCK TABLE public.receipt_original_revisions IN SHARE MODE;
      SELECT pg_export_snapshot();\n`);
    const first=await lines[Symbol.asyncIterator]().next();
    check(!first.done && /^[a-f0-9]+-[a-f0-9]+-[0-9]+$/i.test(first.value),'Could not acquire source publication fence');
    const result=await fn(first.value);
    child.stdin.end('COMMIT;\n');
    check(await closed===0,'Publication fence was lost; bundle not sealed');
    return result;
  } finally {clearTimeout(timeout); lines.close(); if(child.exitCode===null && child.signalCode===null && !child.stdin.writableEnded) child.stdin.end('ROLLBACK;\n'); await closed;}
}
async function newBundle(out) {
  await privateDir(dirname(out));
  await mkdir(out,{mode:0o700}); // Never overwrite previous bundles or reuse an aborted attempt.
  await mkdir(join(out,'originals'),{mode:0o700});
}
export async function capture({pg,db,originals,out,sourceSha,onPinned}) {
  check(hex(sourceSha,40),'Expected a full source SHA'); quotedDb(db);
  await privateDir(pg.socket); await privateDir(originals);
  await newBundle(out);
  const manifest = await withSnapshot(pg,db,async snapshot=>{
    const prefix="BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET TRANSACTION SNAPSHOT '"+snapshot+"'; ";
    const schemaVersion=await schemaKey(pg,db,prefix);
    const refs=await ready(pg,db,prefix);
    if(onPinned) await onPinned(); // Integration test can observe a separately blocked writer.
    const dump=join(out,'archive.pg');
    await pg.run('pg_dump',['-Fc','--no-owner','--no-acl','--snapshot='+snapshot,'--file',dump,'-d',db]);
    await sync(dump);
    const files=[{kind:'database',path:'archive.pg',...await fileHash(dump)}];
    for (const ref of refs) {
      await copyOriginal(originals,join(out,'originals'),ref);
      files.push({kind:'asset',path:ref.path,bytes:ref.bytes,sha256:ref.sha256});
    }
    const m={version:1,sourceSha,schemaVersion,files};
    await checkRestoreEvidence({directory:out,manifest:m,expectedSourceSha:sourceSha,expectedSchemaVersion:schemaVersion,assetReferences:refs});
    return m;
  });
  // No usable manifest is published until dump, copies, independent checks and fence release succeed.
  await sync(join(out,'originals'),true);
  await sync(out,true);
  const bytes=Buffer.from(JSON.stringify(manifest)+'\n');
  await writeFile(join(out,'manifest.json'),bytes,{flag:'wx',mode:0o600,flush:true});
  await sync(out,true); await sync(dirname(out),true);
  return {manifestSha256:hash(bytes),readyOriginals:manifest.files.length-1,sourceSha,mode:'BACKUP_ONLY'};
}
export async function restoreHeld({pg,db,bundle,originals,sourceSha,manifestSha256,issueOriginalAudit=false}) {
  check(hex(sourceSha,40) && hex(manifestSha256,64),'Require independent source and manifest digests');
  check(/^ph_restore_[a-z0-9_]+$/.test(quotedDb(db)),'Use a fresh ph_restore_ database');
  await privateDir(pg.socket); await privateDir(bundle); await privateDir(dirname(originals));
  const mPath=join(bundle,'manifest.json');
  const mStat=await lstat(mPath);check(mStat.isFile() && mStat.size<=32*1024*1024,'Invalid manifest');
  const mBytes=await readFile(mPath);check(hash(mBytes)===manifestSha256,'Untrusted manifest digest');
  const manifest=JSON.parse(mBytes);
  check(manifest.sourceSha===sourceSha && manifest.files?.some(f=>f.kind==='database' && f.path==='archive.pg'),'Wrong build or archive');
  await verifyManifest(bundle,manifest);
  // This is *not* an in-place restore. Require a separate, non-networked, otherwise empty
  // cluster and no other login roles. Never stop/drop/overwrite an existing DB or directory.
  check(await pg.sql('postgres',`SELECT current_setting('listen_addresses')='' AND NOT EXISTS
    (SELECT FROM pg_database WHERE datname NOT IN ('postgres','template0','template1')) AND NOT EXISTS
    (SELECT FROM pg_roles WHERE rolcanlogin AND rolname<>current_user)`)==='t','Target must be an unused isolated socket-only cluster');
  await mkdir(originals,{mode:0o700});
  await pg.run('createdb',['-T','template0',db]);
  const generation=randomBytes(32).toString('hex');
  const marker='pharmacy-recovery-hold:v1:'+generation;
  await pg.sql('postgres',`COMMENT ON DATABASE "${db}" IS '${marker}'`);
  await pg.run('pg_restore',['--no-owner','--no-acl','--single-transaction','--exit-on-error','-d',db,join(bundle,'archive.pg')]);
  const markerQuery=`SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname=current_database()`;
  check(await pg.sql(db,markerQuery)===marker,'Restore lost Recovery Hold');
  const schemaVersion=await schemaKey(pg,db);
  const refs=await ready(pg,db,'BEGIN READ ONLY; ');
  await checkRestoreEvidence({directory:bundle,manifest,expectedSourceSha:sourceSha,expectedSchemaVersion:schemaVersion,assetReferences:refs});
  for(const ref of refs) {
    await copyOriginal(join(bundle,'originals'),originals,ref);
    const restored=await fileHash(join(originals,basename(ref.path)));
    check(restored.bytes===ref.bytes && restored.sha256===ref.sha256,'Restored original differs on disk');
  }
  await sync(originals,true); await sync(dirname(originals),true);
  const result={sourceSha,schemaVersion,readyOriginals:refs.length,mode:'RECOVERY_HOLD',newWritesAllowed:false,externalDispatchAllowed:false};
  if (issueOriginalAudit === true) {
    // Optional comparison receipt, never a permission or an activation decision.
    result.originalAuditSha256 = await issueAuditSeal({pg,db,originals,sourceSha,manifestSha256,schemaKey,marker,refs});
  }
  return result;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,bin,socket,port,role,db,originals,bundle,sha,digest,flag,...extra]=process.argv.slice(2);
  const issueOriginalAudit=flag==='--issue-original-audit';
  check(extra.length===0 && ((mode==='capture' && !digest && flag===undefined)
    || (mode==='restore-held' && digest && (flag===undefined || issueOriginalAudit))),
    'Usage: capture|restore-held /pg/bin /private/socket port role db /originals /bundle sourceSHA [trustedManifestSHA256 [--issue-original-audit]]');
  const pg=pgTools(bin,socket,role,port);
  console.log(JSON.stringify(mode==='capture'?await capture({pg,db,originals,out:bundle,sourceSha:sha})
    :await restoreHeld({pg,db,originals,bundle,sourceSha:sha,manifestSha256:digest,issueOriginalAudit})));
}
