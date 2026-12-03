const {createRequire}=require('node:module');const r=createRequire(process.cwd()+'/package.json');
const {randomUUID,randomBytes}=require('node:crypto');
const assert=require('node:assert/strict'); const req=r('supertest'); const {PrismaClient}=r('@prisma/client'); const ownerUrl=process.env.DATABASE_URL; const db=new PrismaClient({datasourceUrl:ownerUrl});
const restricted=Boolean(process.env.RECEIPT_TEST_RUNTIME_URL);
if(restricted) process.env.DATABASE_URL=process.env.RECEIPT_TEST_RUNTIME_URL;
const app=r('./dist/app').default;
const p='/api/v1/admin';let token='';
function at(route){const q=req(app).post(p+route);return token?q.set('Authorization','Bearer '+token):q;}
async function post(route,body,ok=200){const res=await at(route).send(body);assert.equal(res.status,ok,route+' '+JSON.stringify(res.body.error));console.log(res.status,route);return res.body.data;}
async function run(){
  assert.equal(process.env.NODE_ENV,'test');
  assert.match(process.env.RECEIPT_TEST_PGDATA || '', /^\/tmp\/receipt-source-[a-zA-Z0-9]+\/data$/);
  assert.equal(require('node:fs').realpathSync((await db.$queryRaw`SHOW data_directory`)[0].data_directory),require('node:fs').realpathSync(process.env.RECEIPT_TEST_PGDATA));
  assert.equal(new URL(process.env.DATABASE_URL).hostname,'127.0.0.1');assert.equal(new URL(process.env.DATABASE_URL).pathname,'/postgres');assert.equal(await db.tenant.count(),0);
  const tenant=await db.tenant.create({data:{name:'合成藥局',slug:'default',plan:'pro'}});
  const role=await db.role.create({data:{tenantId:tenant.id,name:'合成驗收人員'}});
  for (const right of ['manage:pos','read:products','read:orders','create:products','update:products','release:product_batches']){
    const [action,resource]=right.split(':');const perm=await db.permission.upsert({where:{action_resource:{action,resource}},create:{action,resource},update:{}});
    await db.rolePermission.create({data:{roleId:role.id,permissionId:perm.id}});
  }
  const pw=randomBytes(18).toString('hex'); const actor=await db.user.create({data:{tenantId:tenant.id,email:'test@example.test',passwordHash:await r('./dist/lib/password').hashPassword(pw),employeeCode:'TEST',fullName:'測試',userRoles:{create:{roleId:role.id}}}});
  const product=await db.product.create({data:{tenantId:tenant.id,sku:'TEST',stockUnitLabel:'片',name:'合成品',retailPrice:20,costPrice:9}});
  const loc=await db.stockLocation.create({data:{tenantId:tenant.id,storeId:tenant.id,name:'測試庫位',code:'QA'}});
  token=(await post('/auth/login',{email:actor.email,password:pw})).accessToken;
  const op=(rt,body,ok=200)=>post('/inventory/operations/'+rt,{commandId:randomUUID(),...body},ok);
  const line=await op('purchase-lines',{productId:product.id,stockLocationId:loc.id,orderedQuantity:10});
  const approvalArg={purchaseLineId:line.id,lineRevision:1,batchNumber:'QA-LOT',expiryDate:'2099-01-01T00:00:00.000Z',sourceRevision:'DELIVERY-A/1',unitCost:'10',delivered:8,released:7,quarantined:1,pending:0,rejected:0};
  const a=await op('receipt-approvals',approvalArg);await op('deliveries',{approvalId:a.id});
  const b=await op('receipt-approvals',{...approvalArg,lineRevision:2,sourceRevision:'DELIVERY-B/1',delivered:2,released:2,quarantined:0});await op('deliveries',{approvalId:b.id});
  assert.equal(await db.productBatch.count(),1);assert.equal(await db.receiptCostLayer.count(),2);
  await post('/product-batches',{productId:product.id,batchNumber:'LEGACY',expiryDate:'2099-01-01T00:00:00.000Z',quantity:2,costPrice:10},201);
  await post('/product-batches',{productId:product.id,batchNumber:'EXTREME',expiryDate:'2099-01-01T00:00:00.000Z',quantity:2,costPrice:100000000},400);
  const rec=await req(app).get(p+'/inventory/stock-reconciliation').set('Authorization','Bearer '+token);
  if (restricted) {
    const rdb=r('./dist/lib/prisma').basePrisma;
    const [proof]=await rdb.$queryRaw`SELECT current_user AS actor, row_security_active('product_batches') AS lots, row_security_active('stores') AS stores FROM pg_roles WHERE rolname=current_user AND NOT (rolsuper OR rolbypassrls)`;
    assert.deepEqual(proof,{actor:'receipt_runtime',lots:true,stores:true});

    const replay=await req(app).get(p+'/inventory/operations/ledger-replay/'+product.id).set('Authorization','Bearer '+token);
    assert.equal(replay.status,200);assert.equal(replay.body.data.matches,true);
    const sums={};for(const b of replay.body.data.rows) sums[b.disposition]=(sums[b.disposition]||0)+Number(b.stored);
    assert.deepEqual(sums,{RELEASED:9,QUARANTINE:3});
  }
  assert.equal(rec.status,200,JSON.stringify(rec.body));const row=rec.body.data.data[0];
  assert.deepEqual([row.releasedQuantity,row.eligibleReleasedQuantity,row.quarantineQuantity,row.physicalBatchQuantity],[9,9,3,12]);
  assert.equal(await db.productBatch.count(),2);assert.equal(await db.receiptCostLayer.count(),3);
  const draft=randomUUID(),lineId=randomUUID();
  const source=v=>'rd1:'+draft+':'+lineId+':'+v;
  const fields={productId:product.id,baseUnit:'片',batchNumber:'VERIFIED',expiryDate:'2099-01-01',quantity:'2.00',note:'',quarantineQuantity:'1',unitCost:'10.0000'};
  const payload={title:'Synthetic fixture',lines:[{id:lineId,reviewed:true,fields}]};
  const save=async(expectedRevision)=>{
    const res=await req(app).put(p+'/receiving-drafts/'+draft).set('Authorization','Bearer '+token).send({expectedRevision,payload});
    assert.equal(res.status,200,JSON.stringify(res.body)); return res.body.data;
  };
  assert.equal((await save(0)).revision,1);
  const po=()=>op('purchase-lines',{productId:product.id,stockLocationId:loc.id,orderedQuantity:2});
  const line2=await po();
  const args={...approvalArg,purchaseLineId:line2.id,sourceRevision:source(1),delivered:2,released:1,quarantined:1,batchNumber:fields.batchNumber};
  const counts=async()=>[await db.receiptApproval.count(),await db.receiptDelivery.count(),await db.stockEntry.count(),await db.receiptCostLayer.count(),(await db.product.findFirstOrThrow()).stockQuantity];
  const before=await counts();
  await op('receipt-approvals',{...args,sourceRevision:'rd1:malformed'},400);
  await op('receipt-approvals',{...args,sourceRevision:source(2)},409);
  await op('receipt-approvals',{...args,released:2,quarantined:0},409);
  await op('receipt-approvals',{...args,unitCost:'10.01'},409);
  const other=await db.user.create({data:{tenantId:tenant.id,email:'second@example.test',passwordHash:await r('./dist/lib/password').hashPassword(pw),employeeCode:'SECOND',fullName:'Second',userRoles:{create:{roleId:role.id}}}});
  const original=token; token=(await post('/auth/login',{email:other.email,password:pw})).accessToken;
  await op('receipt-approvals',args,409);token=original;
  assert.deepEqual(await counts(),before);
  // Historical JSON may contain two lines differing only by UUID case. Fail
  // closed even when the first line would pass all other checks.
  const ambiguousDraft=randomUUID(); const mixed={...payload,lines:[...payload.lines,{...payload.lines[0],id:lineId.toUpperCase()}]};
  await db.receivingDraft.create({data:{id:ambiguousDraft,tenantId:tenant.id,ownerId:actor.id,revision:1,title:mixed.title,payload:mixed}});
  await db.receivingDraftRevision.create({data:{draftId:ambiguousDraft,tenantId:tenant.id,ownerId:actor.id,revision:1,payload:mixed}});
  await op('receipt-approvals',{...args,sourceRevision:'rd1:'+ambiguousDraft+':'+lineId+':1'},409);assert.deepEqual(await counts(),before);
  const stale=await op('receipt-approvals',args);
  assert.equal((await save(1)).revision,2);
  const prior=await counts();
  await op('deliveries',{approvalId:stale.id},409);assert.deepEqual(await counts(),prior);
  const current=await op('receipt-approvals',{...args,sourceRevision:source(2)});
  const cmd={approvalId:current.id,commandId:randomUUID()};
  const posted=await op('deliveries',cmd);const after=await counts();
  assert.equal((await op('deliveries',cmd)).id,posted.id);assert.deepEqual(await counts(),after);
  assert.equal((await save(2)).revision,3);
  await op('receipt-approvals',{...args,sourceRevision:source(3),purchaseLineId:(await po()).id},409);
  assert.deepEqual(await counts(),after);
  const secondary=await db.store.create({data:{tenantId:tenant.id,name:'Synthetic secondary',code:'SECOND'}});
  await db.storeMembership.create({data:{tenantId:tenant.id,storeId:secondary.id,userId:actor.id}});
  const scope={tenantId:tenant.id,storeId:secondary.id,actorId:actor.id};
  assert.equal((await at('/inventory/operations/receipt-approvals').set('x-store-id',secondary.id).send({...args,commandId:randomUUID()})).status,403);
  const {withScopedTransaction}=r('./dist/platform/access/scoped-db'),{checkReceiptSource}=r('./dist/modules/inventory/receipt-source');
  await assert.rejects(withScopedTransaction(scope,tx=>checkReceiptSource(tx,scope,actor.id,product.id,{...args,sourceRevision:source(3)})),{errorCode:'RECEIPT_SOURCE_SCOPE_UNKNOWN'});
  const {tenantContext}=r('./dist/lib/tenant.context'),{ReceivingDraftService}=r('./dist/modules/receiving-drafts/receiving-drafts.service');
  await assert.rejects(tenantContext.run({...scope,plan:'pro'},()=>ReceivingDraftService.save(draft,actor.id,{expectedRevision:3,payload})),{errorCode:'RECEIPT_SOURCE_SCOPE_UNKNOWN'});
  // Exercise a real second-store posting under the same role with a verified
  // secondary membership, without adding a public multi-store selector to V1.
  assert.deepEqual(await counts(),after);
  await tenantContext.run({...scope,plan:'pro'},()=>withScopedTransaction(scope,async tx=>{
    await r('./dist/platform/access/capabilities').requireCapability(tx,scope,'create:products');
    await r('./dist/lib/inventory-posting').InventoryPostingService.receiveBatch(tx,{productId:product.id,
      batchNumber:'SECOND-ONLY',expiryDate:'2099-01-01T00:00:00.000Z',quantity:7,costPrice:9},actor.id);
  }));
  assert.equal((await db.product.findUniqueOrThrow({where:{id:product.id}})).stockQuantity,after[4]+7);
  const primary={...scope,storeId:tenant.id};
  if(restricted) assert.equal(await withScopedTransaction(primary,tx=>tx.productBatch.count({where:{batchNumber:'SECOND-ONLY'}})),0);
  const withTwoStores=await counts();
  for (const filter of ['','?differenceOnly=true']) {
    const r=await req(app).get(p+'/inventory/stock-reconciliation'+filter).set('Authorization','Bearer '+token);
    assert.equal(r.status,409);assert.equal(r.body.error.code,'RECONCILIATION_SCOPE_UNKNOWN');
  }
  assert.deepEqual(await counts(),withTwoStores);
  // An explicitly counted pack is a separate source datum from delivered base units.
  const revisionId = randomUUID();
  await db.$transaction(async tx => {
    const pack = await tx.productPackage.create({data:{tenantId:tenant.id,productId:product.id}});
    await tx.productPackageRevision.create({data:{id:revisionId,tenantId:tenant.id,packageId:pack.id,revision:1,
      label:'盒',contents:'二片',unitsPerPackage:2,identifierCount:1,source:'TEST_ONLY',reason:'TEST_ONLY',
      validFrom:new Date('2020-01-01'),actorId:actor.id}});
    await tx.productPackageIdentifier.create({data:{tenantId:tenant.id,revisionId,namespace:'MANUFACTURER',value:'000020'}});
  });
  const packArgs = {...args, purchaseLineId:(await po()).id, sourceRevision:'SUPPLIER-PACK-01', packageRevisionId:revisionId};
  const priorPack = await counts();
  await op('receipt-approvals',packArgs,409);
  await op('receipt-approvals',{...packArgs,packageCount:2},409);
  assert.deepEqual(await counts(),priorPack);
  const approved = await op('receipt-approvals',{...packArgs,packageCount:1});
  const delivery = {commandId:randomUUID(),approvalId:approved.id};
  const firstPack = await op('deliveries',delivery);
  await db.productPackageRevision.update({where:{id:revisionId},data:{retiredAt:new Date(),retiredById:actor.id,retirementReason:'TEST_ONLY'}});
  assert.equal((await op('deliveries',delivery)).id,firstPack.id);
  assert.deepEqual(await db.receiptApproval.findUniqueOrThrow({where:{id:approved.id},select:{
    packageRevisionId:true,packageCount:true,unitsPerPackage:true,stockUnitAtReceipt:true,delivered:true
  }}),{packageRevisionId:revisionId,packageCount:1,unitsPerPackage:2,stockUnitAtReceipt:'片',delivered:2});
  await op('receipt-approvals',{...packArgs,purchaseLineId:(await po()).id,packageCount:1},409);
  console.log('PASS explicit receipt pack count, base-unit validation, immutable conversion and replay after retirement');
  console.log('role:',restricted?'limited runtime (RLS proved)':'fixture owner (NOT RLS evidence)');
  console.log('PASS immutable revision, private scope, same-command replay, one posting per source line, mixed stock and cost boundary');

}run().finally(async()=>{await db.$disconnect(); await r('./dist/lib/prisma').prisma.$disconnect()}).catch(e=>{console.error(e);process.exitCode=1});
