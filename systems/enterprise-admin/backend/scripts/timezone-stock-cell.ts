// Synthetic, private-socket matrix only. Called once per fresh database, never against a store.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import request from 'supertest';
import type { PrismaClient } from '@prisma/client';
import app from '../src/app';
import { signAccessToken } from '../src/lib/jwt';
import { InventoryPostingService } from '../src/lib/inventory-posting';
import { tenantContext } from '../src/lib/tenant.context';
import { saleExpiryCutoff } from '../src/lib/batch-expiry';
import { grantFixtureRole } from '../src/__tests__/helpers/live-role-fixture';

type Cell = {owner: PrismaClient; basePrisma: PrismaClient; nodeZone: string; dbZone: string};
export async function verifyStockTimeCell({owner, basePrisma, nodeZone, dbZone}: Cell) {
  const url = new URL(process.env.DATABASE_URL!);
  assert.match(url.pathname, /^\/rc2_tz_[0-2][0-2]$/);
  assert.equal(url.username, 'tz_runtime'); assert.equal(url.hostname, 'localhost');
  assert.match(url.searchParams.get('host') ?? '', /\/phrc-[a-zA-Z0-9]+\/tzmatrix$/);
  assert.equal(process.env.TZ,nodeZone);
  for (const [client,role] of [[owner,'fixture_owner'],[basePrisma,'tz_runtime']] as const) {
    const [actual] = await client.$queryRaw<{db:string;role:string;zone:string;listen:string}[]>`
      SELECT current_database() AS db, current_user::text AS role, current_setting('TimeZone') AS zone,
        current_setting('listen_addresses') AS listen`;
    assert.deepEqual(actual,{db:url.pathname.slice(1),role,zone:dbZone,listen:''});
  }
  const slug = 'time-stock-' + randomUUID();
  const { id: tenantId } = await owner.tenant.create({data:{slug,name:slug,plan:'pro'}});
  const actor = await owner.user.create({data:{tenantId,email:slug+'@example.test',fullName:'Synthetic time fixture',passwordHash:'not-a-login-hash'}});
  const permissions = ['read:products','create:products','update:products','release:product_batches','manage:pos','create:orders','read:orders'];
  await grantFixtureRole(owner,tenantId,actor.id,permissions);
  const token = signAccessToken({userId:actor.id,email:actor.email,tenantId,plan:'pro',permissions});
  const who = {tenantId, storeId:tenantId};
  const {id:customerId}= await owner.customer.create({data:{tenantId,phone:'WALK_IN'}});
  const {id:shiftId}=await owner.shift.create({data:{tenantId,staffId:actor.id}});
  const {id:stockLocationId}=await owner.stockLocation.create({data:{...who,code:'TZ-SHELF',name:'Synthetic shelf'}});
  const createProduct = (sku:string,stockQuantity:number) => owner.product.create({data:{sku,name:sku,stockQuantity,tenantId,retailPrice:20,costPrice:10}});
  const product=await createProduct('TZ-CUTOFF',10);
  const server=app.listen(0,'127.0.0.1');
  try {
  const requestApi = async(route:string,body?:object,status=200) => {
    const path='/api/v1/admin'+route;
    const res=await (body?request(server).post(path).send(body):request(server).get(path)).set('Authorization','Bearer '+token);
    assert.equal(res.status,status,route+' '+JSON.stringify(res.body)); return res.body.data;
  };
  const before = Date.now();
  const cutoff = saleExpiryCutoff();
  const lots=await owner.$transaction(async tx=>{
    await tx.$queryRaw`SELECT set_config('pharmacy.ledger_writer','2',true)`;
    const ids:string[]=[];
    for(const [ms,quantity,reserved] of [[-1,7,0],[0,3,1]] as const) {
      const lot=await tx.productBatch.create({data:{...who,productId:product.id,batchNumber:'Boundary '+ms,expiryDate:new Date(+cutoff+ms),quantity,costPrice:10,status:'RELEASED'}});
      await tx.stockBalance.create({data:{...who,productId:product.id,batchId:lot.id,quantity,reserved,disposition:'RELEASED'}});
      ids.push(lot.id);
    }
    return ids;
  });
  await requestApi('/inventory/products/'+product.id+'/packages',{label:'Synthetic pack',contents:'One',stockUnitLabel:'unit',
    unitsPerPackage:1,source:'synthetic label',reason:'fixture reviewed',validFrom:'2020-01-01T00:00:00Z',validUntil:null,
    identifiers:[{namespace:'MANUFACTURER',value:'TZ-PACK'}]},201);
  const catalog=await requestApi('/pos/products?q=TZ-CUTOFF');
  const lookup=await requestApi('/pos/products/lookup?code=TZ-CUTOFF');
  const barcode=await requestApi('/pos/packages/lookup?namespace=MANUFACTURER&value=TZ-PACK');
  const reconciliation=await requestApi('/inventory/stock-reconciliation');
  const reconciliationRow=reconciliation.data.find((p:{id:string})=>p.id===product.id);
  const quantities={catalog:catalog[0].eligibleReleasedQuantity,sku:lookup[0].eligibleReleasedQuantity,
    package:barcode[0].product.eligibleReleasedQuantity,gross:reconciliationRow.eligibleReleasedQuantity,expired:reconciliationRow.expiredQuantity};
  const payload={commandId:randomUUID(),shiftId,customerId,paymentMethod:'CASH',cartItems:[{productId:product.id,quantity:2}]};
  const sale=await requestApi('/pos/checkout',payload,201);
  const replay=await requestApi('/pos/checkout',payload,201);
  assert.equal(replay.id,sale.id);
  const allocations=await owner.saleBatchAllocation.findMany({where:{tenantId,orderId:sale.id},select:{batchId:true,quantity:true}});
  assert.deepEqual(allocations,[{batchId:lots[1],quantity:2}]);
  assert.equal(+saleExpiryCutoff(),+cutoff,'fixture crossed real Taipei midnight; restart this cell');
  assert.deepEqual(quantities,{catalog:2,sku:2,package:2,gross:3,expired:7},'HTTP product, exact SKU, reviewed package (net) vs reconciliation (gross)');

  const second=await createProduct('TZ-RECEIPT',0);
  const op=(route:string,body:object,status=200)=>requestApi('/inventory/operations/'+route,{commandId:randomUUID(),...body},status);
  const line=await op('purchase-lines',{productId:second.id,stockLocationId,orderedQuantity:3});
  const expiryDates=['2099-01-01T00:00:00.000Z','2098-12-31T16:00:00.000Z','2099-01-01T16:00:00.000Z'];
  for (const [i,expiryDate] of expiryDates.entries()) {
    const approval=await op('receipt-approvals',{purchaseLineId:line.id,lineRevision:i+1,batchNumber:'ONE-PRINTED-LOT',
      expiryDate,unitCost:'5.0000',delivered:1,released:1,quarantined:0,pending:0,rejected:0,sourceRevision:'Synthetic receipt '+i});
    const args={commandId:randomUUID(),approvalId:approval.id};
    const delivery=await op('deliveries',args,i===2?409:200);
    if(i===1) assert.deepEqual(await op('deliveries',args),delivery,'no second movement on replay');
  }
  const lot=await owner.productBatch.findFirstOrThrow({where:{tenantId,productId:second.id}});
  assert.equal(lot.quantity,2);assert.equal(lot.expiryDate.toISOString(),expiryDates[0]);
  const approvals=await owner.receiptApproval.findMany({where:{tenantId,purchaseLineId:line.id}});
  assert.deepEqual(approvals.map(a=>a.expiryDate.toISOString()).sort(),[...expiryDates].sort(),'each observation keeps its own raw expiry');
  assert.equal(await owner.inventoryTransaction.count({where:{tenantId,productId:second.id,type:'IN'}}),2);
  // The next Taipei day at 16:00Z: the last, conditional FEFO write
  // must re-read the clock and roll back changes already made to balances and product.
  const midnight=Date.parse('2098-12-31T16:00:00Z'); let reads=0;
  await assert.rejects(tenantContext.run({tenantId,storeId:tenantId,actorId:actor.id,plan:'pro'},()=>
    basePrisma.$transaction(tx=>InventoryPostingService.debitSale(tx,[{productId:second.id,quantity:1}],
      ()=>new Date(reads++===0 ? midnight-1 : midnight)))),
    (err:unknown)=>err instanceof Error && err.message.includes('批次庫存或效期狀態已變更'));
  assert.equal(reads,2);
  assert.equal((await owner.product.findUniqueOrThrow({where:{id:second.id}})).stockQuantity,2);
  assert.equal((await owner.productBatch.findUniqueOrThrow({where:{id:lot.id}})).quantity,2);
  assert.equal((await owner.stockBalance.findFirstOrThrow({where:{tenantId,batchId:lot.id}})).quantity,2);
  // Lock the real PostgreSQL product row in one session, witness the ordinary
  // application UPDATE waiting in another, then move only the injected business
  // clock across midnight. No machine clock changes or timing-based lock claims.
  let requestResult: Promise<{error:unknown}>|undefined, fakeTime=midnight-1, waiting=false;
  const clockReads:number[]=[];
  try {
    await owner.$transaction(async tx=>{
      await tx.$queryRaw`SELECT id FROM products WHERE id=${second.id} AND tenant_id=${tenantId} FOR UPDATE`;
      requestResult=tenantContext.run({tenantId,storeId:tenantId,actorId:actor.id,plan:'pro'},()=>
        basePrisma.$transaction(appTx=>InventoryPostingService.debitSale(appTx,[{productId:second.id,quantity:1}],
          ()=>{clockReads.push(fakeTime);return new Date(fakeTime);}),{timeout:10000}))
        .then(()=>({error:null}),error=>({error}));
      const cutoff=Date.now()+3000;
      while(Date.now()<cutoff && !waiting){
        const [result]=await tx.$queryRaw<{waiting:boolean}[]>`
          SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database()
            AND usename='tz_runtime' AND wait_event_type='Lock'
            AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`;
        waiting=result.waiting;
        if(!waiting) await delay(20);
      }
      fakeTime=midnight;
      assert(waiting,'actual application UPDATE was not witnessed waiting behind the product row lock');
      assert.deepEqual(clockReads,[],'expiry clock must not be cached before the lock is acquired');
    },{timeout:8000});
  } finally {
    const outcome=await requestResult;
    if(waiting){
      assert(outcome?.error instanceof Error && outcome.error.message.includes('無足夠可出庫批次'));
      assert.deepEqual(clockReads,[midnight]);
    }
  }
  assert.equal((await owner.product.findUniqueOrThrow({where:{id:second.id}})).stockQuantity,2);
  assert.equal((await owner.productBatch.findUniqueOrThrow({where:{id:lot.id}})).quantity,2);
  assert.equal((await owner.stockBalance.findFirstOrThrow({where:{tenantId,batchId:lot.id}})).quantity,2);
  assert.equal(await owner.inventoryTransaction.count({where:{tenantId,productId:second.id,type:'OUT'}}),0);
  const order=await owner.order.findUniqueOrThrow({where:{id:sale.id}});
  const movement=await owner.inventoryTransaction.findFirstOrThrow({where:{tenantId,productId:second.id,type:'IN'}});
  const actualWrites=[order.createdAt,lot.receivedAt,movement.createdAt];
  for(const instant of actualWrites) assert.ok(+instant>=before-2 && +instant<=Date.now()+2,
    'real HTTP/Prisma write must read back within the observed operation window');
  const defaults=await owner.$transaction(async tx=>{
    const [clock]=await tx.$queryRaw<{utc:Date;local:Date}[]>`SELECT (now() AT TIME ZONE 'UTC')::timestamp(3) AS utc, now()::timestamp(3) AS local`;
    const id=randomUUID();
    await tx.$queryRaw`SELECT set_config('pharmacy.ledger_writer','2',true)`;
    await tx.$executeRaw`INSERT INTO orders(id,customer_id,total_amount,tenant_id,store_id,updated_at) VALUES (${id},${customerId},0,${tenantId},${tenantId},now())`;
    await tx.$executeRaw`INSERT INTO product_batches(id,product_id,tenant_id,store_id,batch_number,expiry_date,cost_price) VALUES (${id},${product.id},${tenantId},${tenantId},'TZ-DEFAULT',timestamp '2099-01-01',5)`;
    await tx.$executeRaw`INSERT INTO inventory_transactions(id,product_id,type,quantity,tenant_id,store_id,writer_generation) VALUES (${id},${product.id},'ADJUSTMENT',0,${tenantId},${tenantId},2)`;
    const dates=[
      (await tx.order.findUniqueOrThrow({where:{id}})).createdAt,
      (await tx.productBatch.findUniqueOrThrow({where:{id}})).receivedAt,
      (await tx.inventoryTransaction.findUniqueOrThrow({where:{id}})).createdAt,
    ];
    for(const d of dates) assert.equal(+d,+clock.local,'session wall time stored by SQL omitted-column DEFAULT; not a UTC instant');
    return {dbZone,rawDefaultReadAsUtcOffsetMs:+clock.local-(+clock.utc),fields:['orders.created_at','product_batches.received_at','inventory_transactions.created_at']};
  });
  return {quantities,productionPrismaWritesInWindow:actualWrites.length,midnightFefoRollback:reads===2,midnightLockWaitObserved:waiting,fefoAllocated:2,replayAdditionalSale:0,acceptedSamePrintedDate:2,rejectedDifferentPrintedDate:1,defaults};
  } finally { await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve())); }
}

// Explicit private worker entry; imported use by the parallel report matrix has no side effect.
if (require.main===module && process.argv[2]==='--owned-cell') {
  (async()=>{
    const {PrismaClient}=await import('@prisma/client');
    const {basePrisma}=await import('../src/lib/prisma');
    const target=new URL(process.env.DATABASE_URL!), ownerUrl=new URL(process.env.MATRIX_OWNER_URL!);
    assert.equal(ownerUrl.username,'fixture_owner');
    const expected=new URL(target);expected.username='fixture_owner';assert.equal(ownerUrl.href,expected.href);
    const owner=new PrismaClient({datasourceUrl:ownerUrl.href});
    const nodeZone=process.env.TZ!, dbZone=process.argv[3];
    assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone,nodeZone);
    try { console.log('STOCK_CELL '+JSON.stringify({nodeZone,dbZone,...await verifyStockTimeCell({owner,basePrisma,nodeZone,dbZone})})); }
    finally { await Promise.all([basePrisma.$disconnect(),owner.$disconnect()]); }
  })().catch(err=>{console.error(err);process.exitCode=1;});
}
