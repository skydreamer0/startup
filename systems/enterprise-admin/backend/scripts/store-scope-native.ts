// Starts its own disposable loopback PostgreSQL. Never reads an existing connection string.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { legacyFixture, checkMigratedSale, checkExpiryWhileLocked } from './wave2-a-migration-fixture';
import { PrismaClient } from '@prisma/client';
import { grantFixtureRole } from '../src/__tests__/helpers/live-role-fixture';

const backend = path.resolve(__dirname, '..');
const migrations = path.join(backend, 'prisma/migrations');
const run = randomUUID();
const container = 'pharmacy-scope-' + run;
const workspace = mkdtempSync(path.join(tmpdir(), container));
const database = 'scope_test';
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const sql = (input: string, ...args: string[]) => execFileSync('docker',
  ['exec', '-i', container, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', database, ...args],
  { input, encoding: 'utf8' }).trim();
let owner: PrismaClient | undefined;
let stopRuntime: (() => Promise<void>) | undefined;
let owned = false;

async function main() {
  docker('run', '-d', '--name', container, '--label', 'pharmacy.scope=' + run, '-p', '127.0.0.1::5432',
    '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-e', 'POSTGRES_DB=' + database, 'postgres:15');
  owned = true;
  const binding = docker('port', container, '5432/tcp').match(/^127\.0\.0\.1:(\d+)$/);
  assert.ok(binding);
  const suffix = '@127.0.0.1:' + binding[1] + '/' + database;
  const ownerUrl = 'postgresql://postgres' + suffix;
  for (let attempt=0; ; attempt++) {
    try { docker('exec', container, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', 'postgres'); break; }
    catch (error) { if (attempt === 60) throw error; await new Promise(r => setTimeout(r, 250)); }
  }
  assert.equal(sql('SELECT count(*) FROM pg_tables WHERE schemaname=\'public\''), '0');
  const deploy = (schema: string) => execFileSync(path.join(backend, 'node_modules/.bin/prisma'),
    ['migrate', 'deploy', '--schema', schema], { cwd: backend, encoding: 'utf8', env: { ...process.env, DATABASE_URL: ownerUrl } });
  mkdirSync(path.join(workspace, 'migrations'));
  for (const name of readdirSync(migrations).filter(n => n < '20261203' || n === 'migration_lock.toml')) {
    cpSync(path.join(migrations, name), path.join(workspace, 'migrations', name), { recursive: true });
  }
  const schema = path.join(backend, 'prisma/schema.prisma');
  cpSync(schema, path.join(workspace, 'schema.prisma'));
  deploy(path.join(workspace, 'schema.prisma'));
  const [a,b, ua,ub,pa,pb,lot, permission,ra,rb] = Array.from({length:10}, () => randomUUID());
  sql(`INSERT INTO tenants(id,slug,name) VALUES ('${a}','default','A'),('${b}','test-b','B');
    INSERT INTO users(id,email,full_name,password_hash,employee_code,tenant_id,updated_at) VALUES
    ('${ua}','a@example.invalid','A','unused','EMP-A','${a}',now()),('${ub}','b@example.invalid','B','unused','EMP-B','${b}',now());
    INSERT INTO products(id,tenant_id,name,sku,cost_price,retail_price,stock_quantity,updated_at) VALUES
    ('${pa}','${a}','A','00123',1,2,7,now()),('${pb}','${b}','B','00123',1,2,0,now());
    INSERT INTO product_batches(id,tenant_id,product_id,batch_number,expiry_date,quantity,cost_price)
    VALUES ('${lot}','${a}','${pa}','lot','2099-12-31',7,2);
    INSERT INTO permissions(id,action,resource,updated_at) VALUES ('${permission}','manage','pos',now());
    INSERT INTO roles(id,tenant_id,name,updated_at) VALUES ('${ra}','${a}','CASHIER',now()),('${rb}','${b}','CASHIER',now());
    INSERT INTO user_roles VALUES ('${ua}','${ra}'),('${ub}','${rb}');
    INSERT INTO role_permissions VALUES ('${ra}','${permission}'),('${rb}','${permission}');`);
  const [emptyBatch, referencedBatch, originalReceipt, observedProduct, observedBatch, auditOnlyBatch] = Array.from({ length: 6 }, () => randomUUID());
  sql(`INSERT INTO products(id,tenant_id,name,sku,cost_price,retail_price,stock_quantity,updated_at)
    VALUES ('${observedProduct}','${a}','Observed only','OBS-ONLY',1,2,2,now());
    INSERT INTO product_batches(id,tenant_id,product_id,batch_number,expiry_date,quantity,cost_price)
    VALUES ('${observedBatch}','${a}','${observedProduct}','observed-only','2099-12-31',2,2),
           ('${auditOnlyBatch}','${a}','${pa}','audit-only','2099-12-31',0,2),
           ('${emptyBatch}','${a}','${pa}','empty','2099-12-31',0,2),
           ('${referencedBatch}','${a}','${pa}','depleted','2099-12-31',0,2);
    INSERT INTO inventory_transactions(id,tenant_id,product_id,batch_id,type,quantity,cost_price_at_receipt)
    VALUES ('${originalReceipt}','${a}','${pa}','${lot}','IN',7,2),
           ('${randomUUID()}','${a}','${pa}','${referencedBatch}','IN',1,2);`);
  const legacy = legacyFixture(a, ua, pa);
  sql(legacy.seed);
  const original = sql(legacy.digest);
  assert.match(original,/^[a-f0-9]{64}$/);
  deploy(schema);
  assert.equal(sql(legacy.digest), original, 'V1 receipt, payment, sale line and reviewed package changed');
  assert.match(deploy(schema), /No pending migrations/);
  assert.equal(sql("SELECT count(*) FROM stores WHERE id=tenant_id AND code='PRIMARY'"), '2');
  assert.equal(sql("SELECT count(*) FROM stock_balances WHERE stock_location_id IS NULL AND quantity=7 AND disposition='QUARANTINE'"), '1');
  assert.equal(sql("SELECT count(*) FROM stock_entries e JOIN inventory_transactions m ON m.id=e.movement_id WHERE e.delta=7 AND m.source_type='LEGACY_OPENING' AND m.cost_price_at_receipt IS NULL AND m.actor_id IS NULL"), '1');
  sql('CREATE ROLE scope_runtime LOGIN');
  sql(readFileSync(path.join(backend,'prisma/roles/runtime-grants.sql'),'utf8'), '-v', 'runtime_role=scope_runtime');
  process.env.DATABASE_URL = 'postgresql://scope_runtime'+suffix+'?connection_limit=1';
  process.env.JWT_ACCESS_SECRET = randomBytes(40).toString('hex');
  process.env.JWT_REFRESH_SECRET = randomBytes(40).toString('hex');
  process.env.NODE_ENV = 'test';
  const { default: app } = await import('../src/app');
  const { withScopedTransaction } = await import('../src/platform/access/scoped-db');
  const { basePrisma, prisma } = await import('../src/lib/prisma');
  const { tenantContext } = await import('../src/lib/tenant.context');
  const { requireCapability } = await import('../src/platform/access/capabilities');
  stopRuntime = () => basePrisma.$disconnect();
  owner = new PrismaClient({datasourceUrl:ownerUrl});
  const scopes = [{tenantId:a,storeId:a,actorId:ua},{tenantId:b,storeId:b,actorId:ub}];
  await checkMigratedSale(owner, legacy.line, a);
  const { resolvePackagePostingSnapshot } = await import('../src/modules/catalog/application/package-posting-snapshot');
  const selected = { productId:pa, packageRevisionId:legacy.rev, packageCount:2 };
  const {snapshot,savedLine}=await withScopedTransaction(scopes[0],async tx=>{
    const snapshot=await resolvePackagePostingSnapshot(tx,scopes[0],selected);
    const savedLine=await tx.orderItem.create({data:{orderId:legacy.order,productId:pa,unitPrice:2,...snapshot}});
    return {snapshot,savedLine};
  });
  assert.deepEqual(snapshot,{packageRevisionId:legacy.rev, packageCount:2, unitsPerPackage:3, stockUnitAtSale:'錠', quantity:6});
  await checkExpiryWhileLocked(owner, a, pa, ua, rev =>
    withScopedTransaction(scopes[0],tx=>resolvePackagePostingSnapshot(tx,scopes[0],{...selected,packageRevisionId:rev})));
  // A mismatched supplied scope cannot change the database transaction identity.
  await assert.rejects(withScopedTransaction(scopes[1],tx => resolvePackagePostingSnapshot(tx,scopes[0],selected)),{statusCode:409});
  await assert.rejects(withScopedTransaction(scopes[1],tx => resolvePackagePostingSnapshot(tx,scopes[1],selected)),{statusCode:409});
  await assert.rejects(withScopedTransaction(scopes[0],tx => resolvePackagePostingSnapshot(tx,scopes[0],{...selected,productId:pb})),{statusCode:409});
  await assert.rejects(withScopedTransaction(scopes[0],tx => resolvePackagePostingSnapshot(tx,scopes[0],{...selected,packageCount:2147483647})),{statusCode:422});
  // This line explicitly records the chosen revision. Its later readback must
  // not consult a newly-reviewed or retired pack. The legacy sibling stays unknown.
  await owner.productPackageRevision.update({where:{id:legacy.rev},data:{retiredAt:new Date(),retiredById:ua,retirementReason:'TEST_ONLY'}});
  await assert.rejects(withScopedTransaction(scopes[0],tx => resolvePackagePostingSnapshot(tx,scopes[0],selected)),{statusCode:409});
  const saved = await withScopedTransaction(scopes[0],tx=>tx.orderItem.findUniqueOrThrow({where:{id:savedLine.id}}));
  assert.equal(saved.quantity,6); assert.equal(saved.unitsPerPackage,3); assert.equal(saved.packageRevisionId,legacy.rev);
  await checkMigratedSale(owner,legacy.line,a);
  const otherStore = randomUUID();
  const otherBStore = randomUUID();
  for(const [index,scope] of scopes.entries()) {
    const extra=index===0 ? otherStore : otherBStore;
    await owner.store.create({data:{id:extra,tenantId:scope.tenantId,code:'NEXT',name:'Unactivated'}});
    for (const storeId of [scope.storeId,extra]) {
      await owner.stockLocation.create({data:{tenantId:scope.tenantId,storeId,code:'MAIN',name:storeId}});
    }
  }
  // No transaction context denies scoped raw SELECT, including after rollback and pool reuse.
  await tenantContext.run({...scopes[0],plan:'free',requestPermissions:[]},async()=>{
    await assert.rejects(withScopedTransaction(scopes[0],tx=>requireCapability(tx,scopes[0],'manage:pos')),{statusCode:403});
  });
  // A clerk in the upgraded database reads and deletes through the restricted runtime login.
  const clerk = await owner.user.create({data:{tenantId:a,email:'batch-clerk@example.invalid',fullName:'QA',passwordHash:'unused'}});
  const batchGrants = ['read:products', 'update:products'];
  await grantFixtureRole(owner,a,clerk.id,batchGrants);
  const {signAccessToken} = await import('../src/lib/jwt');
  const batchToken = (permissions:string[]) => signAccessToken({userId:clerk.id,tenantId:a,email:clerk.email,permissions});
  const batchApi = '/api/v1/admin/product-batches/';
  // A pre-cutover lot with an observed remainder but no historical receipt.
  const observedFacts = () => owner!.inventoryTransaction.findMany({where:{batchId:observedBatch}});
  const beforeObserved = await observedFacts();
  assert.deepEqual(beforeObserved.map(row=>[row.type,row.sourceType,row.quantity]),[['OPENING','LEGACY_OPENING',2]]);
  const observed = await request(app).get(batchApi+observedBatch).auth(batchToken(['read:products']),{type:'bearer'}).expect(200);
  assert.deepEqual(observed.body.data.receiptMovements,[]);
  assert.deepEqual(observed.body.data.saleAllocations,[]);
  assert.equal(observed.body.data._count.saleAllocations,0);
  assert.deepEqual(await observedFacts(),beforeObserved);
  const auditSnapshot = {status:'QUARANTINE',expiryDate:'2099-12-31T00:00:00.000Z',costPrice:'2'};
  const audit = await owner.productBatchChange.create({data:{tenantId:a,productId:pa,batchId:auditOnlyBatch,actorId:clerk.id,
    operation:'COST',before:{...auditSnapshot,costPrice:'1'},after:auditSnapshot,reason:'Synthetic prior cost correction'}});
  const stockSource = await owner.inventoryTransaction.create({data:{tenantId:a,productId:pa,batchId:lot,
    type:'OUT',quantity:1,sourceType:'TEST_ONLY',sourceId:randomUUID()}});
  const allocation = await owner.saleBatchAllocation.create({data:{
    tenantId:a,orderId:legacy.order,orderItemId:legacy.line,productId:pa,batchId:lot,
    movementId:stockSource.id,quantity:1,expiryDateAtSale:new Date('2099-12-31'),
  }});
  const facts = () => owner!.inventoryTransaction.findMany({where:{batchId:lot},orderBy:{id:'asc'}});
  const beforeTrace = await facts();
  assert.deepEqual(beforeTrace.map(row => row.type).sort(), ['IN','OPENING','OUT']);
  assert.ok(beforeTrace.some(row => row.type==='OPENING' && row.sourceType==='LEGACY_OPENING'));
  const trace = await request(app).get(batchApi+lot).auth(batchToken(['read:products']),{type:'bearer'}).expect(200);
  assert.deepEqual(trace.body.data.receiptMovements.map((m:{id:string;type:string;quantity:number})=>[m.id,m.type,m.quantity]),
    [[originalReceipt,'IN',7]]);
  assert.deepEqual(trace.body.data.saleAllocations.map((row:{id:string;movementId:string})=>[row.id,row.movementId]),
    [[allocation.id,stockSource.id]]);
  assert.equal(trace.body.data._count.saleAllocations,1);
  assert.deepEqual(await facts(),beforeTrace);
  await request(app).delete(batchApi+emptyBatch).auth(batchToken(['read:products']),{type:'bearer'}).expect(403);
  const remove = (id:string) => request(app).delete(batchApi+id).auth(batchToken(batchGrants),{type:'bearer'});
  await remove(auditOnlyBatch).expect(400);
  await remove(referencedBatch).expect(400);
  await remove(lot).expect(400);
  await remove(emptyBatch).expect(200);
  await assert.rejects(withScopedTransaction({tenantId:a,storeId:a,actorId:clerk.id},
    tx=>tx.productBatch.delete({where:{id:referencedBatch}})),{code:'P2003'});
  const [rights] = await basePrisma.$queryRaw<{deleteFacts:boolean;truncateBatches:boolean}[]>`SELECT
    has_table_privilege(current_user,'inventory_transactions','DELETE') AS "deleteFacts",
    has_table_privilege(current_user,'product_batches','TRUNCATE') AS "truncateBatches"`;
  assert.deepEqual(rights,{deleteFacts:false,truncateBatches:false});
  assert.equal(await owner.productBatch.count({where:{id:emptyBatch}}),0);
  assert.equal(await owner.productBatch.count({where:{id:auditOnlyBatch,quantity:0}}),1);
  assert.deepEqual(await owner.productBatchChange.findUniqueOrThrow({where:{id:audit.id}}),audit);
  console.log('PASS migration-only observation returns no invented receipt; zero-stock audit-only lot and original audit preserved after restricted HTTP delete refusal');
  assert.equal(await owner.productBatch.count({where:{id:referencedBatch,quantity:0}}),1);
  assert.equal(await owner.inventoryTransaction.count({where:{id:stockSource.id}}),1);
  assert.deepEqual(await facts(),beforeTrace);
  console.log('PASS migrated OPENING and linked OUT excluded from receipt trace, genuine IN retained, restricted runtime empty-batch delete, read-only and referenced batch deletion denied');
  const {authMiddleware}=await import('../src/middleware/auth.middleware');
  const express=(await import('express')).default;
  const guardTest=express(); // test-only route; uses the actual authentication and transaction guard
  guardTest.get('/write-capability',authMiddleware,async (_req,res)=>{
    try {
      await withScopedTransaction(scopes[0],tx=>requireCapability(tx,scopes[0],'manage:pos'));
      res.sendStatus(204);
    } catch(e) {
      if(e && typeof e==='object' && 'statusCode' in e && e.statusCode===403) res.sendStatus(403); else throw e;
    }
  });
  for(const [claims,status] of [[[],403],[['manage:pos'],204]] as const){
    const token=signAccessToken({userId:ua,tenantId:a,email:'a@example.invalid',permissions:[...claims]});
    assert.equal((await request(guardTest).get('/write-capability').set('Authorization','Bearer '+token)).status,status);
  }
  assert.deepEqual(await basePrisma.$queryRaw`SELECT id FROM stock_locations`, []);
  await Promise.all(Array.from({length:10},(_,i)=>withScopedTransaction(scopes[i%2],async tx=>{
    const rows=await tx.$queryRaw<{name:string}[]>`SELECT name FROM stock_locations`;
    assert.deepEqual(rows,[{name:scopes[i%2].storeId}]);
    await requireCapability(tx,scopes[i%2],'manage:pos');
  })));
  await assert.rejects(withScopedTransaction(scopes[0], async tx => {
    assert.equal(await tx.stockLocation.count(),1); throw new Error('rollback-control');
  }), /rollback-control/);
  assert.deepEqual(await basePrisma.$queryRaw`SELECT id FROM stock_locations`, []);
  for (const scope of scopes) {
    await tenantContext.run({...scope,plan:'free'},async()=>{
      assert.equal(await prisma.stockLocation.count(),1);
      assert.equal(await prisma.$transaction(async tx=>tx.stockLocation.count()),1);
      assert.deepEqual(await prisma.$transaction([prisma.stockLocation.count(),prisma.stockLocation.count()]),[1,1]);
      let reads = 0;
      const extended = prisma.$extends({ query: { stockLocation: {
        async count({args, query}) { reads++; return query(args); },
      } } }).$extends({ name: 'verify chained extension' });
      assert.equal(await extended.$transaction(tx => tx.stockLocation.count()), 1);
      assert.deepEqual(await extended.$transaction([extended.stockLocation.count()]), [1]);
      assert.equal(reads, 2);
      const [product]=await prisma.product.findMany({where:{sku:'00123'}}); assert.equal(product.tenantId,scope.tenantId);
    });
  }
  await assert.rejects(owner.stockLocation.create({data:{tenantId:a,storeId:b,code:'WRONG',name:'wrong'}}), {code:'P2003'});
  await assert.rejects(owner.inventoryTransaction.updateMany({where:{sourceType:'LEGACY_OPENING'},data:{reason:'edit'}}));
  const ownBin=await owner.stockLocation.findFirstOrThrow({where:{tenantId:a,storeId:a}});
  const foreignBin=await owner.stockLocation.findFirstOrThrow({where:{tenantId:a,storeId:otherStore}});
  await assert.rejects(owner.purchaseLine.create({data:{tenantId:a,storeId:a,productId:pa,stockLocationId:foreignBin.id,actorId:ua,orderedQuantity:1}}),{code:'P2003'});
  await withScopedTransaction(scopes[0],tx=>tx.purchaseLine.create({data:{tenantId:a,storeId:a,productId:pa,stockLocationId:ownBin.id,actorId:ua,orderedQuantity:1}}));
  await assert.rejects(withScopedTransaction(scopes[1],tx=>tx.purchaseLine.create({data:{tenantId:a,storeId:a,productId:pa,stockLocationId:ownBin.id,actorId:ua,orderedQuantity:1}})));
  assert.equal((await request(app).get('/api/v1/admin/pos/categories')).status,401);
  for(const [index,scope] of scopes.entries()) {
    const api=request(app);
    const login=await api.post('/api/v1/admin/pos/staff-login').set('x-tenant-id',scope.tenantId).send({employeeCode:index===0?'EMP-A':'EMP-B'});
    assert.equal(login.status,200);
    const token=login.body.data.accessToken;
    const read=(url:string)=>api.get('/api/v1/admin/'+url).set('Authorization','Bearer '+token);
    assert.deepEqual((await read('organization/stock-locations')).body.data.map((x:{name:string})=>x.name),[scope.storeId]);
    assert.equal((await read('pos/checkout-context')).status,200);
    const wrongTenant = await read('pos/checkout-context').set('x-tenant-id',scopes[1-index].tenantId);
    assert.equal(wrongTenant.status,401);
    assert.equal(wrongTenant.body.error.code,'TOKEN_INVALID');
    assert.equal(wrongTenant.body.data,undefined);
    assert.equal((await read('pos/checkout-context').set('x-store-id',otherStore)).status,403);
    await owner.rolePermission.delete({where:{roleId_permissionId:{roleId:index===0?ra:rb,permissionId:permission}}});
    assert.equal((await read('pos/checkout-context')).status,403);
    await owner.storeMembership.updateMany({where:{tenantId:scope.tenantId,userId:scope.actorId},data:{revokedAt:new Date()}});
    assert.equal((await read('organization/stock-locations')).status,403);
    assert.deepEqual(await withScopedTransaction(scope,tx=>tx.stockLocation.findMany()),[]);
  }
  console.log('PASS legacy digest and UNKNOWN fields, exact package/active scope and immutable sale snapshot, attenuated HTTP + transaction capability');
  console.log('PASS populated legacy upgrade, idempotent deploy, immutable opening, 2 tenants × 2 stores, role grants, compound FK, restricted HTTP, live revocation, raw/Prisma/pooled scope');
}
main().catch(error=>{ console.error(error); process.exitCode=1; }).finally(async()=>{
  try { await stopRuntime?.(); await owner?.$disconnect(); }
  finally {
    if(owned) { assert.equal(docker('inspect','--format','{{index .Config.Labels "pharmacy.scope"}}',container),run); docker('rm','-f','-v',container); }
    rmSync(workspace,{recursive:true,force:true});
  }
});
