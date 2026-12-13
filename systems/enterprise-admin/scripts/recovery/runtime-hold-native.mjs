// Product-wiring smoke test. Owns a private PostgreSQL cluster, roles, and directory.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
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
const posterName = 'test_recovery_poster';
const postingTool = fileURLToPath(new URL('./runtime-hold-postings.mjs',import.meta.url));
const digest = text => createHash('sha256').update(text).digest('hex');
const canonical = value => !value || typeof value!=='object' ? JSON.stringify(value) :
  '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
function refundDigest(scope,request) {
  const {commandId,payloadVersion,expectedRevision,...payload}=request;
  assert(!Object.values(payload).some(v=>typeof v==='object'));
  return digest(canonical({...scope,kind:'SALE_REFUND',commandId,payloadVersion,
    resultVersion:2,expectedRevision,payload}));
}
const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith('PG') && !key.startsWith('PHARMACY_RECOVERY_') && key!=='DATABASE_URL' && key!=='PHARMACY_FINANCE_PROFILE'));
const dir = mkdtempSync(join(tmpdir(), 'ar21-wire-')), data = join(dir, 'data');
const callers = [], servers = [];
const run = (tool, args) => execFileSync(join(pgBin, tool), args, {env:environment, encoding:'utf8', timeout:30_000, maxBuffer:1024*1024});
const sql = (statement) => run('psql', ['-qXAt', '-v', 'ON_ERROR_STOP=1', '-h', dir, '-U', ownerName, '-d', database, '-c', statement]).trim();
const url = (user) => `postgresql://${user}@localhost/${database}?host=${encodeURIComponent(dir)}&connection_limit=2`;
function activeFixture(mode,input) {
  // The reader never imports application code with the posting role or
  // TEST_ONLY_V1 enabled. Each child receives only synthetic inputs.
  const nonce=randomBytes(32).toString('hex');
  const child=spawnSync(process.execPath,['--import',join(backend,'node_modules/tsx/dist/loader.mjs'),postingTool],{
    cwd:backend,env:{PATH:process.env.PATH,HOME:dir,TMPDIR:dir,TSX_DISABLE_CACHE:'1',GOMAXPROCS:'1',
      NODE_ENV:'test',PHARMACY_FINANCE_PROFILE:'TEST_ONLY_V1',DATABASE_URL:url(posterName)},
    input:JSON.stringify({...input,mode,nonce,pid:process.pid,dir}),
    encoding:'utf8',timeout:30_000,maxBuffer:1024*1024,
  });
  assert.equal(child.status,0,child.stderr?.slice(-1800) || String(child.error));
  assert.equal(child.signal,null);
  const lines=child.stdout.split('\n').filter(line=>line.startsWith('AR21_FIXTURE '));
  assert.equal(lines.length,1);
  const packet=JSON.parse(lines[0].slice('AR21_FIXTURE '.length));
  assert.deepEqual([packet.mode,packet.nonce],[mode,nonce]);
  assert.equal(sql(`SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND usename='${posterName}'`),'0');
  return packet.report;
}
function factImage() {
  const tables=['orders','order_items','order_payments','sale_batch_allocations','refund_facts','shifts',
    'inventory_transactions','products','product_batches','stock_entries','stock_balances','receipt_cost_layers',
    'checkout_commands','product_package_revisions','audit_logs'];
  return sql(tables.map(table=>`SELECT '${table}',count(*),
    encode(sha256(convert_to(coalesce(string_agg(to_jsonb(t)::text,E'\\n' ORDER BY to_jsonb(t)::text),''),'UTF8')),'hex')
    FROM public.${table} t`).join(' UNION ALL ')+' ORDER BY 1');
}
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
    const response = await fetch(endpoint+path,{method,body,redirect:'error',headers:{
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
  assert.equal(sql(`SELECT current_user='${ownerName}' AND current_database()='${database}'
    AND inet_client_addr() IS NULL AND current_setting('listen_addresses')=''`),'t');
  sql(`CREATE ROLE ${posterName} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
  for (const script of ['runtime-grants','activate-inventory-ledger']) {
    run('psql',['-qX','-v','ON_ERROR_STOP=1','-h',dir,'-U',ownerName,'-d',database,
      '-v','runtime_role='+posterName,'-f',join(backend,'prisma/roles/'+script+'.sql')]);
  }
  // Current product schema and provisioned primary-store memberships.
  const permissions=[];
  for (const [action, resource] of [['manage','pos'],['register','refund']]) {
    permissions.push(await owner.permission.upsert({where:{action_resource:{action,resource}},create:{action,resource},update:{}}));
  }
  async function actor(slug, tenantId, grants=permissions) {
    const tenant = tenantId ? {id:tenantId} : await owner.tenant.create({data:{name:'Synthetic recovery '+slug,slug,plan:'pro'}});
    const role = await owner.role.create({data:{tenantId:tenant.id,name:'Synthetic operator '+slug}});
    await owner.rolePermission.createMany({data:grants.map(({id})=>({roleId:role.id,permissionId:id}))});
    return owner.user.create({data:{tenantId:tenant.id,email:slug+'@example.test',fullName:'Synthetic operator',passwordHash:'not-used',userRoles:{create:{roleId:role.id}}}});
  }
  const readerActor = await actor('default');
  const sameStoreActor = await actor('second-actor',readerActor.tenantId);
  const foreignActor = await actor('foreign-tenant');
  const checkoutId=randomUUID(), refundId=randomUUID(), pendingId=randomUUID(), absentId=randomUUID(), otherId=randomUUID(), legacyId=randomUUID();
  const tenantId=readerActor.tenantId, storeId=tenantId;
  const scope={tenantId,storeId,actorId:readerActor.id};
  const inventory=[];
  for (const [action,resource] of [['create','products'],['update','products'],['release','product_batches']]) {
    inventory.push(await owner.permission.upsert({where:{action_resource:{action,resource}},create:{action,resource},update:{}}));
  }
  const receiver=await actor('receiver',tenantId,inventory);
  const {id:shiftId}=await owner.shift.create({data:{tenantId,staffId:readerActor.id,openedAt:new Date()}});
  const {id:customerId}=await owner.customer.create({data:{tenantId,name:'Synthetic walk-in',phone:'AR21'}});
  const {id:stockLocationId}=await owner.stockLocation.create({data:{tenantId,storeId,code:'AR21',name:'Synthetic bin'}});
  const {id:productId}=await owner.product.create({data:{tenantId,sku:'AR21',name:'Synthetic package',
    stockUnitLabel:'片',retailPrice:20,costPrice:10}});
  const packageRevisionId=await owner.$transaction(async tx=>{
    const pack=await tx.productPackage.create({data:{tenantId,productId}});
    const revision=await tx.productPackageRevision.create({data:{tenantId,packageId:pack.id,revision:1,
      label:'盒',contents:'三片',unitsPerPackage:3,identifierCount:1,source:'TEST_ONLY',reason:'Recovery fixture',
      validFrom:new Date('2020-01-01T00:00:00.000Z'),actorId:readerActor.id}});
    await tx.productPackageIdentifier.create({data:{tenantId,revisionId:revision.id,namespace:'MANUFACTURER',value:'000003'}});
    return revision.id;
  });
  const checkout={commandId:checkoutId,payloadVersion:2,shiftId,customerId,paymentMethod:'CASH',
    cartItems:[{productId,quantity:3,discountRate:0,packageRevisionId,packageCount:1}]};
  const identify=({id,email,tenantId})=>({id,email,tenantId});
  const inputs={operator:identify(readerActor),receiver:identify(receiver),checkout,stockLocationId,refundId};
  const {original,request,refund,control}=activeFixture('post',inputs);
  const checkoutReceipt=original.result;
  const checkoutHash=digest(JSON.stringify({version:2,shiftId,customerId,salesStaffId:null,
    cartItems:checkout.cartItems,paymentMethod:'CASH',payments:[],orderDiscountAmount:0,orderDiscountNote:''}));
  assert.deepEqual(original,{commandId:checkoutId,status:'SUCCEEDED',payloadHash:checkoutHash,result:checkoutReceipt});
  const orderId=checkoutReceipt.id,orderItemId=checkoutReceipt.items[0].id,paymentId=checkoutReceipt.payments[0].id;
  const expected={tenantId,storeId,orderId};
  const order=await owner.order.findFirstOrThrow({where:{tenantId,storeId,id:orderId}});
  const item=await owner.orderItem.findFirstOrThrow({where:{...expected,id:orderItemId}});
  const payment=await owner.orderPayment.findFirstOrThrow({where:{...expected,id:paymentId}});
  assert.deepEqual([order.status,order.paymentStatus,order.shiftId,order.salesStaffId,order.totalAmount.toFixed(),
    order.financePolicyVersion,payment.amount.toFixed(),payment.method],
    ['completed','partially_refunded',shiftId,readerActor.id,'60','TEST_ONLY_V1','60','CASH']);
  assert.deepEqual([item.productId,item.packageRevisionId,item.packageCount,item.quantity,item.unitsPerPackage,
    item.stockUnitAtSale,item.netAmount.toFixed()],[productId,packageRevisionId,1,3,3,'片','60']);
  assert.equal((await owner.product.findUniqueOrThrow({where:{id:productId}})).stockQuantity,0);
  assert.equal(await owner.order.count(),2);
  assert.equal(await owner.orderPayment.count(),2);
  const proof=await owner.auditLog.findFirstOrThrow({where:{tenantId,storeId,userId:readerActor.id,
    action:'POS_PACKAGE_POST',resourceType:'Order',resourceId:orderId,commandId:checkoutId}});
  const line=JSON.stringify([orderItemId,productId,3,0,packageRevisionId,1,3,'片','60']);
  assert.deepEqual(JSON.parse(proof.newValue),{version:1,packageDigest:
    digest(JSON.stringify([1,tenantId,storeId,readerActor.id,checkoutId,orderId,[line]]))});
  assert.equal(await owner.refundFact.count(),1);
  const fact=await owner.refundFact.findFirstOrThrow({where:{...scope,orderId,orderItemId,paymentId,shiftId,commandId:refundId}});
  const drawer=await owner.shift.findFirstOrThrow({where:{tenantId,storeId,id:fact.shiftId,staffId:fact.actorId}});
  assert(fact.occurredAt>=drawer.openedAt && (!drawer.closedAt || fact.occurredAt<=drawer.closedAt));
  assert.deepEqual([fact.amount.toFixed(),fact.quantity,fact.currency,fact.method,fact.policyVersion,fact.reason],
    ['20',1,'TWD','CASH','TEST_ONLY_V1',request.reason]);
  const businessDate=fact.businessDate.toISOString().slice(0,10);
  assert.equal(businessDate,new Date(fact.occurredAt.getTime()+8*60*60*1000).toISOString().slice(0,10));
  const refundHash=refundDigest(scope,request);
  const refundReceipt={refundId:fact.id,shiftId,orderId,orderItemId,paymentId,amount:'20',quantity:'1',
    method:'CASH',currency:'TWD',remainingAmount:'40',revision:1,policyVersion:'TEST_ONLY_V1',
    occurredAt:fact.occurredAt.toISOString(),businessDate};
  assert.deepEqual(refund,{commandId:refundId,status:'SUCCEEDED',payloadHash:refundHash,resultVersion:2,result:refundReceipt});
  const commandRow={...scope,kind:'POS_CHECKOUT',payloadVersion:2,resultVersion:1,expectedRevision:0,
    payloadHash:checkoutHash,packageProofVersion:1};
  const postedSale=await owner.checkoutCommand.findFirstOrThrow({where:{...commandRow,status:'SUCCEEDED',commandId:checkoutId,orderId}});
  const postedRefund=await owner.checkoutCommand.findFirstOrThrow({where:{...scope,kind:'SALE_REFUND',payloadVersion:2,
    resultVersion:2,expectedRevision:0,payloadHash:refundHash,status:'SUCCEEDED',commandId:refundId}});
  assert.deepEqual(postedSale.result,checkoutReceipt);
  assert.deepEqual(postedRefund.result,refundReceipt);
  // Two isolated incomplete-restore controls. The original sale, package
  // proof, payment and refund remain untouched. Only these new keys lack
  // their own associated fact. The receipt payloads still pass wire checks.
  const absentProof=randomUUID(), absentFact=randomUUID(), absentFactId=randomUUID();
  const missing={...request,commandId:absentFact,orderId:control.id,orderItemId:control.items[0].id,paymentId:control.payments[0].id};
  const missingRefundHash=refundDigest(scope,missing);
  assert.notEqual(missingRefundHash,refundHash);
  const now=new Date();
  const orphan={...refundReceipt,refundId:absentFactId,orderId:missing.orderId,orderItemId:missing.orderItemId,
    paymentId:missing.paymentId,occurredAt:now.toISOString(),businessDate:new Date(now.getTime()+8*60*60*1000).toISOString().slice(0,10)};
  assert(now>=drawer.openedAt && (!drawer.closedAt || now<=drawer.closedAt));
  assert.equal(await owner.order.count({where:{tenantId,storeId,id:control.id,shiftId,salesStaffId:readerActor.id,
    status:'completed',paymentStatus:'paid',financePolicyVersion:'TEST_ONLY_V1',totalAmount:60}}),1);
  assert.equal(await owner.orderPayment.count({where:{tenantId,storeId,id:missing.paymentId,orderId:control.id,
    method:'CASH',amount:60}}),1);
  await owner.checkoutCommand.createMany({data:[
    {...commandRow,commandId:absentProof,orderId,status:'SUCCEEDED',result:checkoutReceipt,completedAt:now},
    {...scope,commandId:absentFact,orderId:postedRefund.orderId,kind:'SALE_REFUND',payloadVersion:2,resultVersion:2,
      expectedRevision:0,payloadHash:missingRefundHash,status:'SUCCEEDED',result:orphan,completedAt:now},
    {...commandRow,commandId:pendingId,status:'PENDING'},
    {...commandRow,commandId:otherId,actorId:sameStoreActor.id,orderId,status:'SUCCEEDED',result:checkoutReceipt,completedAt:now},
    {tenantId:readerActor.tenantId,storeId:readerActor.tenantId,kind:'POS_CHECKOUT',commandId:legacyId,payloadHash:checkoutHash,status:'PENDING'},
  ]});
  assert.equal(await owner.auditLog.count({where:{commandId:absentProof}}),0);
  assert.equal(await owner.refundFact.count({where:{OR:[{commandId:absentFact},{id:absentFactId},{orderId:control.id}]}}),0);
  const snapshot=factImage();
  const checked=activeFixture('verify',{...inputs,original,request,refund,absentProof,missing});
  assert.deepEqual(checked,{activeReceipts:2,activeReplays:2,orphanPackage:503,orphanRefund:'UNKNOWN',orphanPosts:2});
  assert.equal(factImage(),snapshot);
  sql(`ALTER ROLE ${posterName} NOLOGIN`);

  sql(`CREATE ROLE ${readerName} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    REVOKE TEMPORARY ON DATABASE ${database} FROM PUBLIC;
    GRANT USAGE ON SCHEMA public TO ${readerName};
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${readerName};
    ALTER ROLE ${readerName} SET default_transaction_read_only=on;`);

  const readDb=client(readerName);
  delete process.env.PHARMACY_FINANCE_PROFILE;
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
  const [identity]=await basePrisma.$queryRaw`SELECT current_user::text AS actor,current_database()::text AS name,
    current_setting('transaction_read_only')='on' AND inet_client_addr() IS NULL AS restricted,
    current_setting('unix_socket_directories') AS socket`;
  assert.deepEqual(identity,{actor:readerName,name:database,restricted:true,socket:dir});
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
  assert.equal(factImage(),snapshot);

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
  assert.equal(factImage(),snapshot);
  assert.equal((await call('/health')).status,200);
  const readiness=await call('/ready');
  assert.equal(readiness.status,503);
  assert.deepEqual(readiness.body,{status:'not_ready',code:'RECOVERY_HOLD'});
  for (const [kind,id,payloadHash,result,resultVersion] of [
    ['package-checkouts',checkoutId,checkoutHash,checkoutReceipt,undefined],
    ['refund-commands',refundId,refundHash,refundReceipt,2],
  ]) {
    const value=await call(command(kind,id),{token:liveToken});
    assert.equal(value.status,200);
    assert(value.cache.split(',').map(part=>part.trim()).includes('no-store'));
    assert.equal(value.cache,kind==='package-checkouts'?'private, no-store':'no-store');
    assert.deepEqual(value.body,{success:true,data:{commandId:id,status:'SUCCEEDED',payloadHash,result,
      ...(resultVersion ? {resultVersion} : {})}});
  }
  for (const id of [pendingId,absentId,otherId,legacyId]) {
    const value=await call(command('package-checkouts',id),{token:liveToken});
    assert.equal(value.status,200);
    assert.deepEqual(value.body,{success:true,data:{commandId:id,status:'UNKNOWN'}});
  }
  const incomplete=await call(command('package-checkouts',absentProof),{token:liveToken});
  assert.equal(incomplete.status,503);
  assert.equal(incomplete.cache,'private, no-store');
  assert.equal(incomplete.body.success,false);
  assert.equal(incomplete.body.error.code,'COMMAND_UNKNOWN');
  assert.equal(incomplete.body.error.command.outcomeStatus,'UNKNOWN');
  assert(!Object.hasOwn(incomplete.body,'data'));
  const noFact=await call(command('refund-commands',absentFact),{token:liveToken});
  assert.equal(noFact.status,200);
  assert.equal(noFact.cache,'no-store');
  assert.deepEqual(noFact.body,{success:true,data:{commandId:absentFact,status:'UNKNOWN'}});
  assert.equal(factImage(),snapshot);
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
  assert.equal(factImage(),snapshot);
  report={status:'PASS',sourceSha,postgres:sql('SELECT version()'),testedVia:'existing Express routes / signed test JWT / Prisma / PostgreSQL',
    activeReadiness:true,activeLegacyLookup:true,heldReadiness:503,heldOriginalReceipts:2,heldUnknownReceipts:4,deniedScopeOrAuth:5,
    activeEvidence:checked,heldMissingPackageProof:503,heldMissingRefundFact:'UNKNOWN',
    originalPayment:'60',refunded:'20',remaining:'40',independentPayment:'60',policyVersion:fact.policyVersion,postingRoleDisabled:true,
    businessRowsDigest:digest(snapshot),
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
assert(!existsSync(dir));
console.log(JSON.stringify({...report,isolatedClusterRemoved:true},null,2));
