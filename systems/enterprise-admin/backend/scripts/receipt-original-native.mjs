// Runs only against a newly owned loopback PostgreSQL cluster and private
// synthetic image folder. Requires exact tracked source, no external DB.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { rawTables } from './native-table-coverage.mjs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [pgBin, psql, sha, chrome, mode] = process.argv.slice(2);
assert.ok((process.argv.length === 5 || (process.argv.length===6 && isAbsolute(chrome)) || (process.argv.length===7 && isAbsolute(chrome) && mode==='--vision-test' && process.platform==='darwin')) && isAbsolute(pgBin) && isAbsolute(psql) && /^[a-f0-9]{40}$/.test(sha));
assert.notEqual(process.getuid?.(), 0);
const backend=fileURLToPath(new URL('../', import.meta.url));
const readGit=(...args)=>execFileSync('git',args,{cwd:backend,encoding:'utf8',timeout:5_000}).trim();
assert.equal(readGit('rev-parse','HEAD'),sha);
readGit('diff','--exit-code','HEAD','--',':(top)systems/enterprise-admin');
const dir=mkdtempSync(join(realpathSync(tmpdir()),'ar14-native-')), data=join(dir,'db'), photos=join(dir,'images');
const pg=tool=>join(pgBin,tool);
const pass=randomBytes(32).toString('hex'), rt=randomBytes(32).toString('hex');
const passFile=join(dir,'pw');
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('PG')&&!key.startsWith('PHARMACY_')));
Object.assign(env,{NODE_ENV:'test',PGCONNECT_TIMEOUT:'5',
 JWT_ACCESS_SECRET:randomBytes(32).toString('hex'),JWT_REFRESH_SECRET:randomBytes(32).toString('hex')});
const run=(bin,args,overrides={},input)=>execFileSync(bin,args,{cwd:backend,env:{...env,...overrides},input,
 encoding:'utf8',timeout:mode==='--vision-test'?150_000:45_000,maxBuffer:4*1024*1024});
let report;
try {
 const reserve=createServer();
 await new Promise((ok,fail)=>reserve.once('error',fail).listen(0,'127.0.0.1',ok));
 const port=reserve.address().port;
 await new Promise(ok=>reserve.close(ok));
 writeFileSync(passFile,pass,{mode:0o600,flag:'wx'});
 mkdirSync(photos,{mode:0o700});
 run(pg('initdb'),['-D',data,'-U','ar14_owner','-A','scram-sha-256','--pwfile',passFile,'--no-locale','--encoding=UTF8']);
 run(pg('pg_ctl'),['-D',data,'-l',join(dir,'postgres.log'),'-o',`-h 127.0.0.1 -p ${port} -c unix_socket_directories=`,'-w','start']);
 const sql=(database,text,args=[])=>run(psql,['-qXAt','-v','ON_ERROR_STOP=1','-h','127.0.0.1','-p',String(port),'-U','ar14_owner','-d',database,...args],{PGPASSWORD:pass},text).trim();
 assert.equal(sql('postgres','SHOW data_directory'),data);
 sql('postgres','CREATE DATABASE ar14_ready;');
 const endpoint=`@127.0.0.1:${port}/ar14_ready`;
 const owner='postgresql://ar14_owner:'+pass+endpoint;
 const runtime='postgresql://ar14_runtime:'+rt+endpoint;
 sql('ar14_ready',`CREATE ROLE ar14_runtime LOGIN PASSWORD '${rt}'; ALTER ROLE ar14_runtime SET default_transaction_isolation='repeatable read';`);
 // Upgrade an existing schema and an existing product reader, not an empty DB only.
 const prior=join(dir,'prior'), finalName='20261203020000_receipt_original_relations';
 mkdirSync(prior,{mode:0o700});
 copyFileSync(join(backend,'prisma/schema.prisma'),join(prior,'schema.prisma'));
 cpSync(join(backend,'prisma/migrations'),join(prior,'migrations'),{recursive:true,
   filter:src=>!(/^[0-9]{14}_/.test(src.split('/').at(-1)) && src.split('/').at(-1)>=finalName)});
 const deploy=schema=>run(process.execPath,[resolve(backend,'node_modules/prisma/build/index.js'),
   'migrate','deploy','--schema',schema],{DATABASE_URL:owner});
 deploy(join(prior,'schema.prisma'));
 assert.equal(sql('ar14_ready',"SELECT to_regclass('receipt_original_revisions') IS NULL"),'t');
 sql('ar14_ready',`INSERT INTO tenants (id,name,slug) VALUES ('legacy','Legacy','legacy');
   INSERT INTO roles (id,name,tenant_id,updated_at) VALUES ('legacy-role','legacy','legacy',now());
   INSERT INTO permissions (id,action,resource,description,updated_at)
     VALUES ('legacy-read','read','products','Legacy products',now());
   INSERT INTO role_permissions(role_id,permission_id) VALUES ('legacy-role','legacy-read');`);
 deploy(join(backend,'prisma/schema.prisma'));
 const catalogCount=()=>sql('ar14_ready',"SELECT count(*) FROM permissions WHERE action='read' AND resource='receipt_originals'");
 assert.equal(catalogCount(),'0', 'Schema upgrade must not provision a permission');
 // The isolated owner provisions the same catalog key as the application seed,
 // without seeding unrelated roles or assigning it to an existing role.
 sql('ar14_ready',`INSERT INTO permissions (id,action,resource,description,updated_at)
   VALUES ('ar14-read-original','read','receipt_originals','Read own receipt original',now());`);
 assert.equal(catalogCount(),'1');
 assert.equal(sql('ar14_ready',"SELECT permission_id FROM role_permissions WHERE role_id='legacy-role'"),'legacy-read');
 const tables=sql('ar14_ready',"SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename<>'_prisma_migrations' ORDER BY tablename").split('\n');
 assert.deepEqual(tables,[...rawTables].sort());
 console.log('PASS prior schema upgrade, distinct catalog capability, unchanged old role and exact '+tables.length+' application table identities');
 sql('ar14_ready',readFileSync(join(backend,'prisma/roles/runtime-grants.sql'),'utf8'),['-v','runtime_role=ar14_runtime']);
 const result=run(process.execPath,['--import','tsx','scripts/receipt-original-fixture.ts'],{DATABASE_URL:runtime,
   AR14_TEST_OWNER:owner,AR14_TEST_OWNED:data,PHARMACY_RECEIPT_ORIGINAL_ROOT:photos,...(chrome?{AR14_CHROME:chrome}:{}),AR14_RUN_VISION:mode==='--vision-test'?'yes':'no'});
 console.log(result.trim());
 report={status:'PASS',sourceSha:sha};
} finally {
 if(existsSync(join(data,'postmaster.pid'))) run(pg('pg_ctl'),['-D',data,'-m','fast','-w','stop']);
 rmSync(dir,{recursive:true});
}
console.log(JSON.stringify({...report,isolatedClusterAndOriginalsRemoved:!existsSync(dir)}));
