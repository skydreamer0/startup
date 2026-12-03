// Starts its own disposable loopback PostgreSQL. Never reads an existing connection string.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';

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
  deploy(schema);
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
  console.log('PASS populated legacy upgrade, idempotent deploy, immutable opening, 2 tenants × 2 stores, role grants, compound FK, restricted HTTP, live revocation, raw/Prisma/pooled scope');
}
main().catch(error=>{ console.error(error); process.exitCode=1; }).finally(async()=>{
  try { await stopRuntime?.(); await owner?.$disconnect(); }
  finally {
    if(owned) { assert.equal(docker('inspect','--format','{{index .Config.Labels "pharmacy.scope"}}',container),run); docker('rm','-f','-v',container); }
    rmSync(workspace,{recursive:true,force:true});
  }
});
