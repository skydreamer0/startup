// Creates its own password-protected, disposable loopback PG; no external DB is accepted.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
const backend=fileURLToPath(new URL('../',import.meta.url));
const bin=process.env.PG_BINDIR;
assert.ok(bin,'Set PG_BINDIR to native PostgreSQL bin');
const psql=process.env.PSQL || join(bin,'psql');
const jobs=process.argv[2]==='--local-jobs';
const order=process.argv[2]==='--index-order';
assert.ok(process.argv.length===2 || ((jobs || order) && process.argv.length===3));
const temp=mkdtempSync(join(realpathSync(tmpdir()),'pharm-ar13-'));
const data=join(temp,'postgres');
const pass=randomBytes(24).toString('hex'), runtime=randomBytes(24).toString('hex');
const ephemeral=net.createServer(); await new Promise((ok,fail)=>ephemeral.once('error',fail).listen(0,'127.0.0.1',ok));
const port=ephemeral.address().port; await new Promise(ok=>ephemeral.close(ok));
const password=join(temp,'password');writeFileSync(password,pass,{mode:0o600});
let started=false;
const clean=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('PG')&&!k.startsWith('PHARMACY_')));
const env={...clean,PGPASSWORD:pass,PGCONNECT_TIMEOUT:'5',NODE_ENV:'test'};
const run=(bin,args,input,extra={})=>execFileSync(bin,args,{cwd:backend,env:{...env,...extra},encoding:'utf8',input,stdio:['pipe','pipe','inherit']});
const sql=(db,query,...args)=>run(psql,['-XqAt','-v','ON_ERROR_STOP=1','-h','127.0.0.1','-p',String(port),'-U','qa_owner','-d',db,...args],query);
try {
 run(join(bin,'initdb'),['-D',data,'-U','qa_owner','-A','scram-sha-256','--pwfile',password,'--no-locale','--encoding=UTF8']);
 run(join(bin,'pg_ctl'),['-D',data,'-l',join(temp,'server.log'),'-o',`-h 127.0.0.1 -p ${port} -c unix_socket_directories=`,'-w','start']);started=true;
 // Random password, server's own data_directory and exclusive new database prove ownership.
 assert.equal(sql('postgres','show data_directory').trim(),data);
 sql('postgres','CREATE DATABASE ar13_test;');
 sql('ar13_test',`CREATE ROLE ar13_runtime LOGIN PASSWORD '${runtime}';`);
 const suffix='@127.0.0.1:'+port+'/ar13_test';
 const owner='postgresql://qa_owner:'+pass+suffix, url='postgresql://ar13_runtime:'+runtime+suffix;
 run(resolve(backend,'node_modules/.bin/prisma'),['migrate','deploy'],undefined,{DATABASE_URL:owner});
 sql('ar13_test',readFileSync(join(backend,'prisma/roles/runtime-grants.sql'),'utf8'),'-v','runtime_role=ar13_runtime');
 sql('ar13_test',readFileSync(join(backend,'prisma/roles/activate-inventory-ledger.sql'),'utf8'));
 const originals=join(temp,'originals');
 if(jobs) mkdirSync(originals,{mode:0o700});
 const fixture=order?'scripts/receipt-index-order-fixture.ts':jobs?'scripts/receipt-jobs-fixture.ts':'scripts/receipt-outbox-fixture.ts';
 const result=run(process.execPath,['--import','tsx',fixture],undefined,{
   DATABASE_URL:url,AR13_TEST_OWNER:owner,AR13_TEST_OWNED:data,
   ...(jobs ? {PGPASSWORD:'',JWT_ACCESS_SECRET:randomBytes(32).toString('hex'),JWT_REFRESH_SECRET:randomBytes(32).toString('hex'),
     PHARMACY_RECEIPT_ORIGINAL_ROOT:originals,PHARMACY_RECEIPT_OCR:'1'} : {}),
 });
 console.log(result.trim());
} catch(e) {
 if(!started){ try {console.error(readFileSync(join(temp,'server.log'),'utf8'));} catch { /* initdb failed before startup */ } }
 throw e;
} finally {
 if(started) run(join(bin,'pg_ctl'),['-D',data,'-m','fast','-w','stop']);
 rmSync(temp,{recursive:true}); console.log('Disposable cluster removed');
}
