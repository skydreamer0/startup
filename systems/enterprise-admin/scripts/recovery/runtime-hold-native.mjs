// Product-wiring smoke test. Owns a private PostgreSQL cluster, roles, and directory.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [pgBin, sourceSha] = process.argv.slice(2);
if (!isAbsolute(pgBin ?? '') || !/^[a-f0-9]{40}$/.test(sourceSha ?? '') ||
    process.argv.length !== 4 || process.getuid?.() === 0) throw new Error('Expected absolute PostgreSQL bin and fixed source SHA; non-root only.');
const require = createRequire(new URL('../../backend/package.json', import.meta.url));
const backend = fileURLToPath(new URL('../../backend/', import.meta.url));
const git = (...args) => execFileSync('git',args,{cwd:backend,encoding:'utf8',timeout:5000}).trim();
assert.equal(git('rev-parse','HEAD'),sourceSha);
git('diff','--exit-code','HEAD','--',':(top)systems/enterprise-admin');
const { PrismaClient } = require('@prisma/client');
const ownerName = 'test_owner', readerName = 'test_recovery_reader', database = 'test_recovery_wiring';
const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith('PG') && !key.startsWith('PHARMACY_RECOVERY_')));
const dir = mkdtempSync(join(tmpdir(), 'ar21-wire-')), data = join(dir, 'data');
const callers = [], servers = [];
const run = (tool, args) => execFileSync(join(pgBin, tool), args, {env:environment, encoding:'utf8', timeout:30_000, maxBuffer:1024*1024});
const sql = (statement) => run('psql', ['-qXAt', '-v', 'ON_ERROR_STOP=1', '-h', dir, '-U', ownerName, '-d', database, '-c', statement]).trim();
const url = (user) => `postgresql://${user}@localhost/${database}?host=${encodeURIComponent(dir)}&connection_limit=2`;
const client = (user) => {
  const result = new PrismaClient({datasourceUrl:url(user)});
  callers.push(result);
  return result;
};
const stamp = (digest) => {
  assert.match(digest,/^[a-f0-9]{64}$/);
  sql(`COMMENT ON DATABASE ${database} IS 'pharmacy-recovery-hold:v1:${digest}'`);
};
async function loopback(app) {
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  servers.push(server);
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  return async (path, {method='GET', token, headers={}, body}={}) => {
    const response = await fetch(endpoint+path,{method,body,headers:{
      ...(token ? {authorization:`Bearer ${token}`} : {}),...headers,
    },signal:AbortSignal.timeout(5_000)});
    return {status:response.status, cache:response.headers.get('cache-control'),
      body:method==='HEAD' ? null : await response.json()};
  };
}

let report;
try {
  if (!/^\/[\w./-]+$/.test(dir) || dir.length>70) throw new Error('Use a short private TMPDIR path.');
  run('initdb',['-D',data,'-U',ownerName,'--auth-local=trust','--auth-host=reject','--no-locale','-E','UTF8']);
  run('pg_ctl',['-D',data,'-w','-t','12','-l',join(dir,'postgres.log'),'-o',`-h '' -k ${dir}`,'start']);
  run('createdb',['-T','template0','-h',dir,'-U',ownerName,database]);
  assert.equal(sql('SHOW listen_addresses'),'');
  execFileSync(process.execPath,[require.resolve('prisma/build/index.js'),'migrate','deploy'],{
    cwd:backend,env:{...environment,DATABASE_URL:url(ownerName)},encoding:'utf8',timeout:60_000,maxBuffer:2*1024*1024,
  });
  const owner=client(ownerName);
  // Current product schema and provisioned primary-store memberships.
  const permissions=[];
  for (const [action, resource] of [['manage','pos'],['register','refund']]) {
    permissions.push(await owner.permission.upsert({where:{action_resource:{action,resource}},create:{action,resource},update:{}}));
  }
  async function actor(slug, tenantId) {
    const tenant = tenantId ? {id:tenantId} : await owner.tenant.create({data:{name:'Synthetic recovery '+slug,slug,plan:'pro'}});
    const role = await owner.role.create({data:{tenantId:tenant.id,name:'Synthetic operator '+slug}});
    await owner.rolePermission.createMany({data:permissions.map(({id})=>({roleId:role.id,permissionId:id}))});
    return owner.user.create({data:{tenantId:tenant.id,email:slug+'@example.test',fullName:'Synthetic operator',passwordHash:'not-used',userRoles:{create:{roleId:role.id}}}});
  }
  const readerActor = await actor('default');
  const sameStoreActor = await actor('second-actor',readerActor.tenantId);
  const foreignActor = await actor('foreign-tenant');
  const checkoutId=randomUUID(), refundId=randomUUID(), pendingId=randomUUID(), absentId=randomUUID(), otherId=randomUUID(), legacyId=randomUUID();
  const now = new Date();
  const checkoutReceipt={id:randomUUID(),totalAmount:'60.00',proof:'persisted checkout receipt'};
  const refundReceipt={refundId:randomUUID(),orderId:randomUUID(),orderItemId:randomUUID(),paymentId:randomUUID(),
    amount:'20',quantity:'1',method:'CASH',currency:'TWD',remainingAmount:'40',revision:1,policyVersion:'TEST_ONLY_V1',
    occurredAt:now.toISOString(),businessDate:'2026-12-03'};
  const checkoutHash=randomBytes(32).toString('hex'), refundHash=randomBytes(32).toString('hex');
  const commandRow = {tenantId:readerActor.tenantId,storeId:readerActor.tenantId,actorId:readerActor.id,
    kind:'POS_CHECKOUT',payloadVersion:2,resultVersion:1,expectedRevision:0,payloadHash:checkoutHash};
  await owner.checkoutCommand.createMany({data:[
    {...commandRow,commandId:checkoutId,status:'SUCCEEDED',result:checkoutReceipt,completedAt:now},
    {...commandRow,commandId:refundId,kind:'SALE_REFUND',resultVersion:2,payloadHash:refundHash,status:'SUCCEEDED',result:refundReceipt,completedAt:now},
    {...commandRow,commandId:pendingId,status:'PENDING'},
    {...commandRow,commandId:otherId,actorId:sameStoreActor.id,status:'SUCCEEDED',result:checkoutReceipt,completedAt:now},
    {tenantId:readerActor.tenantId,storeId:readerActor.tenantId,kind:'POS_CHECKOUT',commandId:legacyId,payloadHash:checkoutHash,status:'PENDING'},
  ]});

  sql(`CREATE ROLE ${readerName} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    REVOKE TEMPORARY ON DATABASE ${database} FROM PUBLIC;
    GRANT USAGE ON SCHEMA public TO ${readerName};
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${readerName};
    ALTER ROLE ${readerName} SET default_transaction_read_only=on;`);

  const readDb=client(readerName);
  process.env.DATABASE_URL=url(readerName);
  process.env.NODE_ENV='test';
  process.env.JWT_ACCESS_SECRET=randomBytes(32).toString('hex');
  process.env.JWT_REFRESH_SECRET=randomBytes(32).toString('hex');
  const { createApp } = require('./src/app.ts');
  const { basePrisma } = require('./src/lib/prisma.ts');
  const { signAccessToken } = require('./src/lib/jwt.ts');
  const { assertRuntimeRole } = require('./src/platform/access/runtime-role.ts');
  const { prepareRecoveryRuntime, assertDatabaseWriteOpen, assertRecoveryWritesAllowed } = require('./src/platform/recovery/runtime-hold.ts');
  callers.push(basePrisma);
  await assertRuntimeRole(readDb); // Existing readiness/role protection still applies.
  const token = (user, permissions) => signAccessToken({userId:user.id,email:user.email,tenantId:user.tenantId,permissions});
  const liveToken = token(readerActor), sameToken=token(sameStoreActor), foreignToken=token(foreignActor);
  const api = '/api/v1/admin';
  const command = (kind,id) => api+'/pos/'+kind+'/'+id;
  const normal = await prepareRecoveryRuntime(readDb,{});
  assert.equal(normal.mode,'ACTIVE');
  await assertDatabaseWriteOpen(readDb);
  const normalCall=await loopback(createApp(normal));
  assert.equal((await normalCall('/ready')).status,200);
  assert.equal((await normalCall(command('checkout-commands',legacyId),{token:liveToken})).status,200);

  const generation=randomBytes(32).toString('hex');
  const config={PHARMACY_RECOVERY_GENERATION:generation,PHARMACY_RECOVERY_READ_GRANTS:JSON.stringify({
    generation,expiresAt:new Date(Date.now()+600_000).toISOString(),
    grants:[{tenantId:readerActor.tenantId,storeId:readerActor.tenantId,actorId:readerActor.id,kinds:['POS_CHECKOUT','SALE_REFUND']}],
  })};
  await assert.rejects(prepareRecoveryRuntime(readDb,config),/CONFIGURATION_INVALID/);
  stamp(generation);
  await assert.rejects(prepareRecoveryRuntime(readDb,{}),/CONFIGURATION_INVALID/);
  // Exact product process must refuse before attempting to open any interface.
  // The preload is a negative test witness that would throw before any bind.
  const noListen=join(dir,'assert-no-listen.cjs');
  writeFileSync(noListen,"require('node:net').Server.prototype.listen=function(){console.error('FIXTURE_UNEXPECTED_LISTEN');throw Error('Fixture refuses external bind');};\n",{flag:'wx',mode:0o600});
  const rejectedStartup = spawnSync(process.execPath,['--import',join(backend,'node_modules/tsx/dist/loader.mjs'),'--require',noListen,join(backend,'src/server.ts')],{
    cwd:backend, env:{...environment,DATABASE_URL:url(readerName),NODE_ENV:'production',
      JWT_ACCESS_SECRET:process.env.JWT_ACCESS_SECRET,JWT_REFRESH_SECRET:process.env.JWT_REFRESH_SECRET},
    encoding:'utf8',timeout:8_000,maxBuffer:256*1024,
  });
  assert.equal(rejectedStartup.status,1);
  assert.match(rejectedStartup.stderr,/STARTUP_RECOVERY_NOT_READY/);
  assert.doesNotMatch(rejectedStartup.stderr,/FIXTURE_UNEXPECTED_LISTEN/);
  await assert.rejects(prepareRecoveryRuntime(owner,config),/READ_ROLE_REQUIRED/);
  await assert.rejects(prepareRecoveryRuntime(readDb,{...config,PHARMACY_RECOVERY_GENERATION:'0'.repeat(64)}),/CONFIGURATION_INVALID/);
  sql(`GRANT UPDATE (payload_hash) ON public.checkout_commands TO ${readerName}`);
  await assert.rejects(prepareRecoveryRuntime(readDb,config),/READ_ROLE_REQUIRED/);
  sql(`REVOKE UPDATE (payload_hash) ON public.checkout_commands FROM ${readerName}`);
  assert.throws(() => sql(`BEGIN READ WRITE; SET LOCAL ROLE ${readerName};
    UPDATE checkout_commands SET payload_hash=payload_hash WHERE false; COMMIT;`),
    (error) => /permission denied for table checkout_commands/i.test(String(error.stderr)));

  const held = await prepareRecoveryRuntime(readDb,config);
  assert.equal(held.mode,'RECOVERY_HOLD');
  await assert.rejects(assertDatabaseWriteOpen(readDb),{errorCode:'RECOVERY_HOLD',statusCode:503});
  assert.throws(()=>assertRecoveryWritesAllowed(held),{errorCode:'RECOVERY_HOLD',statusCode:503});
  const call = await loopback(createApp(held));
  const commandsBefore=await owner.checkoutCommand.findMany({orderBy:{commandId:'asc'}});
  const userBefore=await owner.user.findMany({orderBy:{id:'asc'}});
  const counts = () => Promise.all([owner.order.count(),owner.orderPayment.count(),owner.refundFact.count(),
    owner.inventoryTransaction.count(),owner.productBatch.count(),owner.receivingDraft.count(),owner.auditLog.count()]);
  const beforeCounts=await counts();
  assert.equal((await call('/health')).status,200);
  assert.deepEqual((await call('/ready')).body,{status:'not_ready',code:'RECOVERY_HOLD'});
  for (const [kind,id,payloadHash,result,resultVersion] of [
    ['package-checkouts',checkoutId,checkoutHash,checkoutReceipt,undefined],
    ['refund-commands',refundId,refundHash,refundReceipt,2],
  ]) {
    const value=await call(command(kind,id),{token:liveToken});
    assert.equal(value.status,200);
    assert.equal(value.cache,'no-store');
    assert.deepEqual(value.body,{success:true,data:{commandId:id,status:'SUCCEEDED',payloadHash,result,
      ...(resultVersion ? {resultVersion} : {})}});
  }
  for (const id of [pendingId,absentId,otherId,legacyId]) {
    const value=await call(command('package-checkouts',id),{token:liveToken});
    assert.deepEqual(value.body,{success:true,data:{commandId:id,status:'UNKNOWN'}});
  }
  assert.equal((await call(command('package-checkouts',checkoutId))).status,401);
  assert.equal((await call(command('package-checkouts',checkoutId),{token:sameToken})).status,403);
  assert.equal((await call(command('package-checkouts',checkoutId),{token:foreignToken,headers:{'x-tenant-id':readerActor.tenantId}})).status,401);
  assert.equal((await call(command('package-checkouts',checkoutId),{token:liveToken,headers:{'x-store-id':randomUUID()}})).status,403);
  assert.equal((await call(command('refund-commands',refundId),{token:token(readerActor,['manage:pos'])})).status,403);

  const blocked = [
    ['POST',api+'/pos/checkout'],['POST',api+'/pos/package-checkouts'],['POST',api+'/pos/refund-commands'],
    ['PUT',api+'/receiving-drafts/'+randomUUID()],['POST',api+'/auth/login'],['POST',api+'/line/webhook'],
    ['GET',command('checkout-commands',legacyId)],['GET',api+'/pos/receipt/'+randomUUID()],
    ['GET',api+'/pos/orders/today'],['HEAD',command('package-checkouts',checkoutId)],
  ];
  for(const [method,path] of blocked) {
    const value=await call(path,{method,token:liveToken,headers:{'content-type':'application/json'},...(method==='POST'||method==='PUT'?{body:'{malformed'}:{})});
    assert.equal(value.status,503);
    if (method!=='HEAD') assert.equal(value.body.error.command.outcomeStatus,'UNKNOWN');
  }
  assert.deepEqual(await owner.checkoutCommand.findMany({orderBy:{commandId:'asc'}}),commandsBefore);
  assert.deepEqual(await owner.user.findMany({orderBy:{id:'asc'}}),userBefore);
  assert.deepEqual(await counts(),beforeCounts);
  report={status:'PASS',sourceSha,postgres:sql('SELECT version()'),testedVia:'existing Express routes / signed test JWT / Prisma / PostgreSQL',
    activeReadiness:true,activeLegacyLookup:true,heldReadiness:503,heldOriginalReceipts:2,heldUnknownReceipts:4,deniedScopeOrAuth:5,
    blockedHttpOperations:blocked.length,readOnlyRoleAccepted:true,writableColumnRoleRejected:true,
    wrongOrMissingGenerationRejected:true,markedBootstrapStoppedBeforeListen:true,writerCheckRejected:true,unchangedData:true,
    liveTransitionOrExternalDispatchVerified:false};
} finally {
  try {
    await Promise.all(servers.map(server=>new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()))));
    await Promise.all(callers.map(db=>db.$disconnect()));
  } finally {
    if (existsSync(join(data,'postmaster.pid'))) run('pg_ctl',['-D',data,'-w','-t','12','-m','fast','stop']);
    rmSync(dir,{recursive:true,force:true});
  }
}
console.log(JSON.stringify({...report,isolatedClusterRemoved:true},null,2));
