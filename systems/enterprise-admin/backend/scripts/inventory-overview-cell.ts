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
import {grantFixtureRole} from '../src/__tests__/helpers/live-role-fixture';
import {signAccessToken} from '../src/lib/jwt';
const r=new URL(process.env.DATABASE_URL!),o=new URL(process.env.MATRIX_OWNER_URL!);
assert.equal(r.hostname,'localhost');assert.ok(r.pathname==='/rc2_inventory_overview' || r.pathname==='/rc2_inventory_legacy');assert.equal(r.username,'overview_runtime');
assert.match(r.searchParams.get('host')??'',/\/phrc-[a-zA-Z0-9]+\/overview$/);const same=new URL(r);same.username='fixture_owner';assert.equal(same.href,o.href);
const owner=new PrismaClient({datasourceUrl:o.href}),server=app.listen(0,'127.0.0.1');
async function run(){
  const [runtime]=await basePrisma.$queryRaw<{role:string;zone:string;local:boolean}[]>`SELECT current_user::text AS role,current_setting('TimeZone') AS zone,inet_client_addr() IS NULL AS local`;
  assert.deepEqual(runtime,{role:'overview_runtime',zone:'Asia/Taipei',local:true});
  if(r.pathname==='/rc2_inventory_legacy'){
    // Migrated pre-cutover data. Neither legacy product quantity (85) nor a new explicit zero
    // row with no matching stock entries is proof of the store's coverage.
    const tenant=await owner.tenant.create({data:{name:'Synthetic legacy',slug:'default',plan:'pro'}});
    const id=tenant.id,email='legacy@fixture.invalid';
    const user=await owner.user.create({data:{tenantId:id,email,fullName:'Legacy fixture',passwordHash:'not-a-login-hash'}});
    await grantFixtureRole(owner,id,user.id,['read:products']);const tok=signAccessToken({tenantId:id,email,userId:user.id,permissions:['read:products']});
    const old=await owner.product.create({data:{tenantId:id,sku:'LEGACY',name:'Legacy',costPrice:1,retailPrice:2,stockQuantity:85}});
    const zero=await owner.product.create({data:{tenantId:id,sku:'ZERO?',name:'Zero?',costPrice:1,retailPrice:2}});
    await owner.stockBalance.create({data:{tenantId:id,storeId:id,productId:zero.id,disposition:'RELEASED',quantity:0}});
    const check=await request(server).get('/api/v1/admin/inventory/operations/overview').set('Authorization','Bearer '+tok).expect(200);
    for(const key of [old.id,zero.id]){
      const item=check.body.data.items.find((x:{id:string})=>x.id===key);
      assert.equal(item.bookQuantity,null);assert.equal(item.sellableQuantity,null);assert.equal(item.bookStockoutState,'unknown');
      assert(item.reasonCodes.includes('COVERAGE_UNPROVEN'));
      assert.equal(item.dataQuality,'incomplete');assert(!item.reasonCodes.includes('LOT_BALANCE_MISMATCH'));
    }
    assert.equal(check.body.data.summary.bookZero,0);console.log('WORKBENCH_LEGACY_PASS unverified positive 85 and unanchored zero both unknown');return;
  }
  const seed=await seedWorkbench(owner);
  const {body}=await request(server).post('/api/v1/admin/auth/login').send({email:seed.email,password:seed.password}).expect(200);
  const auth='Bearer '+body.data.accessToken,route='/api/v1/admin/inventory/operations/overview';
  const read=async(q:Record<string,unknown>={})=>(await request(server).get(route).query(q).set('Authorization',auth).expect(200)).body.data;
  const snapshot=async()=>Promise.all([owner.stockEntry.count(),owner.stockBalance.aggregate({_sum:{quantity:true,reserved:true}}),
    owner.productBatch.aggregate({_sum:{quantity:true}}),owner.inventoryTransaction.count(),owner.stockLocation.count(),owner.order.count(),owner.auditLog.count()]);
  // HTTP captures a fixed, restricted store observation, not a product-wide total.
  const positiveLegacy=await owner.product.findUniqueOrThrow({where:{id:seed.emptyId}});
  assert.equal(positiveLegacy.stockQuantity,85);assert.equal(await owner.stockBalance.count({where:{productId:seed.emptyId}}),0);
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
  assert.ok(item('NEG').reasonCodes.includes('NEGATIVE_QUANTITY'));assert.equal(item('NEG').sellableQuantity,null);assert.equal(item('NEG').sourceObservations.physicalBatchProjection,'-5');
  assert.equal(item('LARGE').bookQuantity,201);assert.equal(item('LARGE').sellableQuantity,201);assert.equal(item('LARGE').locationCount,201);assert.equal(item('LARGE').locations.length,3);
  const paged=await read({limit:1,page:2,risk:'sellable-zero'});
  assert.equal(paged.total,2);assert.equal(paged.items[0].sku,'ZERO');assert.deepEqual(paged.summary,all.summary);
  assert.equal((await read({categoryId:seed.categoryId})).total,8);assert.equal((await read({q:'%'})).total,0);
  assert.equal((await read({q:'lArGe'})).total,1);assert.equal((await read({risk:'reorder'})).total,0);assert.equal((await read({q:'BEYOND',page:2})).items.length,0);
  for(const [query,status] of [[{limit:'101'},400],[{risk:'unsafe'},400],[{page:'0'},400],[{tenantId:seed.tenantId},400]] as const)
    await request(server).get(route).query(query).set('Authorization',auth).expect(status);
  await owner.storeMembership.create({data:{tenantId:seed.tenantId,storeId:seed.otherStoreId,userId:seed.actorId}});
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
  // Change distribution without changing either the lot total or the sum of balances.
  // A whole-product replay alone would miss this; the per-key witness must fail closed.
  const key={tenantId:seed.tenantId,storeId:seed.tenantId,productId:seed.productId};
  const redistribute=async(n:number)=>owner.$transaction([
    owner.stockBalance.updateMany({where:{...key,disposition:'RELEASED'},data:{quantity:{increment:n}}}),
    owner.stockBalance.updateMany({where:{...key,disposition:'QUARANTINE'},data:{quantity:{decrement:n}}}),
  ]);
  await redistribute(1);const unsafe=(await read({q:'MIXED'})).items[0];assert(unsafe.reasonCodes.includes('LEDGER_MISMATCH'));
  assert.equal(unsafe.sellableQuantity,null);assert.equal(unsafe.sourceObservations.storedBalanceQuantity,'100');await redistribute(-1);
  const actualPos=await request(server).get('/api/v1/admin/pos/products/lookup').query({code:'MIXED'}).set('Authorization',auth).expect(200);
  assert.equal(actualPos.body.data[0].eligibleReleasedQuantity,50);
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
  const currentLot=await owner.productBatch.findFirstOrThrow({where:{productId:seed.productId,storeId:seed.tenantId}});
  const secondLot=await owner.productBatch.findFirstOrThrow({where:{productId:seed.productId,storeId:seed.otherStoreId}});
  const list=await request(server).get('/api/v1/admin/product-batches').set('Authorization',auth).query({productId:seed.productId}).expect(200);
  assert.deepEqual(list.body.data.map((x:{id:string})=>x.id),[currentLot.id],'#294 drilldown leaked another store');
  const detail=await request(server).get('/api/v1/admin/product-batches/'+currentLot.id).set('Authorization',auth).expect(200);
  assert.equal(detail.body.data.storeId,seed.tenantId);assert.ok(detail.body.data.receiptMovements.every((x:{storeId:string})=>x.storeId===seed.tenantId));
  await request(server).get('/api/v1/admin/product-batches/'+secondLot.id).set('Authorization',auth).expect(404);

  const pack=await owner.product.create({data:{tenantId:seed.tenantId,sku:'PACK',name:'合成包裝',costPrice:5,retailPrice:10}});
  const packRev=await request(server).post('/api/v1/admin/inventory/products/'+pack.id+'/packages').set('Authorization',auth)
    .send({label:'合成盒',contents:'測試每盒 30 顆',stockUnitLabel:'顆',unitsPerPackage:30,source:'合成來源',reason:'合成人工覆核',
      validFrom:'2020-01-01T00:00:00Z',validUntil:null,identifiers:[{namespace:'MANUFACTURER',value:'TEST-BOX-30'}]}).expect(201);
  const ops=(path:string,payload:Record<string,unknown>,status=200)=>request(server).post('/api/v1/admin/inventory/operations/'+path)
    .set('Authorization',auth).send({commandId:randomUUID(),...payload}).expect(status);
  const line=await ops('purchase-lines',{productId:pack.id,stockLocationId:bin.id,orderedQuantity:90});
  const receipt={purchaseLineId:line.body.data.id,lineRevision:line.body.data.revision,batchNumber:'包裝實測',expiryDate:seed.cutoff.toISOString(),
    sourceRevision:'SYNTHETIC',unitCost:'5',delivered:90,released:90,pending:0,quarantined:0,rejected:0,packageRevisionId:packRev.body.data.id};
  await ops('receipt-approvals',{...receipt,packageCount:2},409);
  const approval=await ops('receipt-approvals',{...receipt,packageCount:3});await ops('deliveries',{approvalId:approval.body.data.id});
  const packed=(await read({q:'PACK'})).items[0];assert.deepEqual([packed.bookQuantity,packed.sellableQuantity,packed.stockUnitLabel],[90,90,'顆']);

  const nearFirst=await read({risk:'near-expiry',limit:1}),nearNext=await read({risk:'near-expiry',limit:1,page:2});
  assert.equal(nearFirst.total,3);assert.equal(nearFirst.items[0].sku,'PACK');assert.equal(nearNext.items[0].sku,'MIXED');
  // Recreate the POS ceiling independently of local released/net amounts.
  const cap=await owner.product.create({data:{tenantId:seed.tenantId,sku:'CAP',name:'合成帳面上限',costPrice:5,retailPrice:10,stockUnitLabel:'顆'}});
  const capLine=(await ops('purchase-lines',{productId:cap.id,stockLocationId:bin.id,orderedQuantity:10})).body.data;
  const capApproval=(await ops('receipt-approvals',{...receipt,purchaseLineId:capLine.id,lineRevision:capLine.revision,batchNumber:'10 顆',
    delivered:10,released:10,packageRevisionId:undefined})).body.data;
  await ops('deliveries',{approvalId:capApproval.id});
  await owner.$transaction(async tx=>{
    await tx.$queryRaw`SELECT set_config('pharmacy.ledger_writer','2',true)`;
    await tx.product.update({where:{id:cap.id},data:{stockQuantity:5}});
    await tx.stockBalance.updateMany({where:{productId:cap.id},data:{reserved:2}});
  });
  const incomplete=(await read({q:'CAP'})).items[0];assert.equal(incomplete.sellableQuantity,null);
  assert.equal(incomplete.sellableStockoutState,'unknown');assert(incomplete.reasonCodes.includes('POS_LIMIT_UNVERIFIED'));
  const cart=await request(server).post('/api/v1/admin/pos/checkout').set('Authorization',auth)
    .send({shiftId:shift.id,commandId:randomUUID(),paymentMethod:'CASH',cartItems:[{productId:cap.id,quantity:6}]}).expect(400);
  assert.match(cart.body.message??cart.body.error?.message??'',/available 5/);
  await owner.stockLocation.update({where:{id:bin.id},data:{archivedAt:new Date()}});
  const noBin=(await read({q:'PACK'})).items[0];
  assert.equal(noBin.bookQuantity,90);assert.equal(noBin.sellableStockoutState,'unknown');assert(noBin.reasonCodes.includes('LOCATION_UNKNOWN'));
  await owner.stockLocation.update({where:{id:bin.id},data:{archivedAt:null}});

  // A scoped nonzero movement without a posting entry does not certify all business was captured.
  await owner.$transaction(async tx=>{
    await tx.$queryRaw`SELECT set_config('pharmacy.ledger_writer','2',true)`;
    await tx.inventoryTransaction.create({data:{tenantId:seed.tenantId,storeId:seed.tenantId,productId:pack.id,stockLocationId:bin.id,
      type:'IN',quantity:1,costPriceAtReceipt:5,sourceType:'SYNTHETIC_INCOMPLETE'}});
  });
  const partial=(await read({q:'PACK'})).items[0];assert.equal(partial.bookQuantity,null);assert.equal(partial.sellableQuantity,null);
  assert(partial.reasonCodes.includes('COVERAGE_UNPROVEN'));
  await owner.product.createMany({data:Array.from({length:1500},(_,i)=>({tenantId:seed.tenantId,sku:'PERF-'+i,name:'效能測試 '+i,costPrice:1,retailPrice:2}))});
  const mark=performance.now();const perf=await read({q:'PERF-',risk:'review',page:60,limit:25});
  assert.equal(perf.total,1500);assert.equal(perf.items.length,25);assert.equal(perf.summary.bookZero,0);
  console.log('WORKBENCH_NATIVE_JOURNEYS '+JSON.stringify({reviewedPackage:'3x30=90 base units',posProjectionCap:'10-2 vs 5; checkout 6 rejected',fixtureCatalog:1500,scopedFilterMs:Math.round(performance.now()-mark)}));
  await owner.storeMembership.updateMany({where:{tenantId:seed.tenantId,userId:seed.actorId},data:{revokedAt:new Date()}});
  const denied=await request(server).get(route).set('Authorization',auth).expect(403);assert.equal(denied.body.data,undefined);
  console.log('WORKBENCH_API_PASS true');
}
run().catch(err=>{console.error(err);process.exitCode=1;}).finally(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));await Promise.all([basePrisma.$disconnect(),owner.$disconnect()]);});
