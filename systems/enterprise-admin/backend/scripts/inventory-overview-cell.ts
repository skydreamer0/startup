import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PrismaClient} from '@prisma/client';
import request from 'supertest';
import app from '../src/app';
import {basePrisma} from '../src/lib/prisma';
import {seedWorkbench} from './inventory-overview-fixture';
import {inventoryOverview,overviewQuery} from '../src/modules/inventory/operations.overview';
import {tenantContext} from '../src/lib/tenant.context';
import {performance} from 'node:perf_hooks';
const r=new URL(process.env.DATABASE_URL!),o=new URL(process.env.MATRIX_OWNER_URL!);
assert.equal(r.hostname,'localhost');assert.equal(r.pathname,'/rc2_inventory_overview');assert.equal(r.username,'overview_runtime');
assert.match(r.searchParams.get('host')??'',/\/phrc-[a-zA-Z0-9]+\/overview$/);const same=new URL(r);same.username='fixture_owner';assert.equal(same.href,o.href);
const owner=new PrismaClient({datasourceUrl:o.href}),server=app.listen(0,'127.0.0.1');
async function run(){
  const [runtime]=await basePrisma.$queryRaw<{role:string;zone:string;local:boolean}[]>`SELECT current_user::text AS role,current_setting('TimeZone') AS zone,inet_client_addr() IS NULL AS local`;
  assert.deepEqual(runtime,{role:'overview_runtime',zone:'Asia/Taipei',local:true});const seed=await seedWorkbench(owner);
  const {body}=await request(server).post('/api/v1/admin/auth/login').send({email:seed.email,password:seed.password}).expect(200);
  const auth='Bearer '+body.data.accessToken,route='/api/v1/admin/inventory/operations/overview';
  const read=async(q:Record<string,unknown>={})=>(await request(server).get(route).query(q).set('Authorization',auth).expect(200)).body.data;
  const snapshot=async()=>Promise.all([owner.stockEntry.count(),owner.stockBalance.aggregate({_sum:{quantity:true,reserved:true}}),
    owner.productBatch.aggregate({_sum:{quantity:true}}),owner.inventoryTransaction.count(),owner.stockLocation.count(),owner.order.count(),owner.auditLog.count()]);
  const before=await snapshot(),start=performance.now(),all=await read({limit:100}),elapsedMs=performance.now()-start;
  assert.equal(all.total,9);assert.equal(all.storeId,seed.tenantId);assert.equal(all.categories.length,1);
  assert.equal(all.categories[0].name,'示範分類');assert.equal(all.summary.matchedProducts,9);assert.equal(all.summary.reorder,null);
  const item=(sku:string)=>all.items.find((p:{sku:string})=>p.sku===sku);
  assert.deepEqual([item('MIXED').bookQuantity,item('MIXED').sellableQuantity,item('MIXED').reservedQuantity,item('MIXED').quarantineQuantity],[100,50,30,20]);
  assert.deepEqual(item('MIXED').locations.map((x:{code:string})=>x.code),['A-03']);
  assert.equal(item('BLOCK').blockedQuantity,100);assert.equal(item('BLOCK').quarantineQuantity,0);
  assert.equal(item('BLOCK').sellableStockoutState,'zero');assert.equal(item('BLOCK').bookStockoutState,'nonzero');
  assert.equal(item('ZERO').bookStockoutState,'zero');assert.equal(item('ZERO').sellableStockoutState,'zero');
  assert.equal(item('EMPTY').bookQuantity,null);assert.equal(item('EMPTY').sellableQuantity,null);assert.equal(item('EMPTY').bookStockoutState,'unknown');
  assert.equal(item('NO-UNIT').stockUnitLabel,null);assert.equal(item('NO-UNIT').sellableQuantity,90);
  assert.equal(item('EXPIRY').expiredQuantity,4);assert.equal(item('EXPIRY').nearExpiryQuantity,7);assert.equal(item('EXPIRY').sellableQuantity,16);
  assert.equal(item('DRIFT').sellableQuantity,null);assert.equal(item('DRIFT').bookQuantity,80);assert.ok(item('DRIFT').reasonCodes.includes('LOT_BALANCE_MISMATCH'));
  assert.ok(item('NEG').reasonCodes.includes('NEGATIVE_QUANTITY'));assert.equal(item('NEG').sellableQuantity,null);
  assert.equal(item('LARGE').bookQuantity,201);assert.equal(item('LARGE').sellableQuantity,201);assert.equal(item('LARGE').locationCount,201);assert.equal(item('LARGE').locations.length,3);
  const paged=await read({limit:1,page:2,risk:'sellable-zero'});
  assert.equal(paged.total,2);assert.equal(paged.items[0].sku,'ZERO');assert.deepEqual(paged.summary,all.summary);
  assert.equal((await read({categoryId:seed.categoryId})).total,8);assert.equal((await read({q:'%'})).total,0);
  assert.equal((await read({q:'lArGe'})).total,1);assert.equal((await read({risk:'reorder'})).total,0);assert.equal((await read({q:'BEYOND',page:2})).items.length,0);
  for(const [query,status] of [[{limit:'101'},400],[{risk:'unsafe'},400],[{page:'0'},400],[{tenantId:seed.tenantId},400]] as const)
    await request(server).get(route).query(query).set('Authorization',auth).expect(status);
  await request(server).get(route).set('Authorization',auth).set('x-store-id',seed.otherStoreId).expect(403);
  await request(server).get(route).set('Authorization',auth).set('x-tenant-id',randomUUID()).expect(401);
  const scope={tenantId:seed.tenantId,storeId:seed.tenantId,actorId:seed.actorId,plan:'pro',requestPermissions:['read:products']};
  async function at(ms:number){return tenantContext.run(scope,()=>inventoryOverview(overviewQuery.parse({q:'EXPIRY'}),new Date(ms)));}
  const justBefore=(await at(+seed.cutoff-1)).items[0], after=(await at(+seed.cutoff)).items[0];
  assert.ok(justBefore&&after&&typeof justBefore==='object'&&typeof after==='object'&&!Array.isArray(after)&&!Array.isArray(justBefore));
  assert.equal(justBefore.nearExpiryQuantity,7);assert.equal(after.nearExpiryQuantity,16);
  assert.deepEqual(await snapshot(),before,'GET cannot append moves, change balances or make receipts');
  console.log('WORKBENCH_API_COUNTS '+JSON.stringify({summary:all.summary,elapsedMs:Math.round(elapsedMs),balances:201,expiry:seed.cutoff.toISOString()}));
  if(process.env.WORKBENCH_CHROME){const mod='./inventory-overview-browser.mjs';await (await import(mod)).checkWorkbenchBrowser(app,seed,process.env.WORKBENCH_CHROME);}
  // An actual checkout plus an observed physical return: return is not a re-credit to saleable stock.
  await owner.customer.create({data:{tenantId:seed.tenantId,phone:'WALK_IN'}});
  const shift=await owner.shift.create({data:{tenantId:seed.tenantId,staffId:seed.actorId}});
  const sale=await request(server).post('/api/v1/admin/pos/checkout').set('Authorization',auth)
    .send({shiftId:shift.id,commandId:randomUUID(),paymentMethod:'CASH',cartItems:[{productId:seed.productId,quantity:1}]}).expect(201);
  const alloc=await owner.saleBatchAllocation.findFirstOrThrow({where:{orderId:sale.body.data.id,tenantId:seed.tenantId}});
  const bin=await owner.stockLocation.findFirstOrThrow({where:{tenantId:seed.tenantId,code:'A-03'}});
  await request(server).post('/api/v1/admin/inventory/operations/returns').set('Authorization',auth)
    .send({commandId:randomUUID(),allocationId:alloc.id,stockLocationId:bin.id,observedBatchId:alloc.batchId,quantity:1,reason:'合成實物退回'}).expect(200);
  const returned=(await read({q:'MIXED'})).items[0];assert.deepEqual([returned.bookQuantity,returned.sellableQuantity,returned.quarantineQuantity],[100,49,21]);
  await owner.storeMembership.updateMany({where:{tenantId:seed.tenantId,userId:seed.actorId},data:{revokedAt:new Date()}});
  const denied=await request(server).get(route).set('Authorization',auth).expect(403);assert.equal(denied.body.data,undefined);
  console.log('WORKBENCH_API_PASS true');
}
run().catch(err=>{console.error(err);process.exitCode=1;}).finally(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));await Promise.all([basePrisma.$disconnect(),owner.$disconnect()]);});
