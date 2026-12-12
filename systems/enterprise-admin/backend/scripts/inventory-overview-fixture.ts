// Synthetic fixture owner contract: no input files, existing user databases or networked PG.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { hashPassword } from '../src/lib/password';
import { grantFixtureRole } from '../src/__tests__/helpers/live-role-fixture';
import { saleExpiryCutoff } from '../src/lib/batch-expiry';

export async function seedWorkbench(owner:PrismaClient) {
  const [conn]=await owner.$queryRaw<{db:string;role:string;s:string;local:boolean}[]>`SELECT current_database() AS db,current_user::text AS role,
    current_setting('unix_socket_directories') AS s, inet_client_addr() IS NULL AND current_setting('listen_addresses')='' AS local`;
  assert.equal(conn.db,'rc2_inventory_overview');assert.equal(conn.role,'fixture_owner');assert.ok(conn.local);
  assert.match(conn.s,/\/phrc-[a-zA-Z0-9]+\/overview$/);
  const who=async(slug:string)=>{
    const {id:tenantId}=await owner.tenant.create({data:{slug,name:'合成測試門市 '+slug,plan:'pro'}});
    const password=randomUUID()+'!A9',email=slug+'@fixture.invalid';
    const actor=await owner.user.create({data:{tenantId,email,fullName:'合成店員',passwordHash:await hashPassword(password)}});
    await grantFixtureRole(owner,tenantId,actor.id,['read:products','create:products','update:products','release:product_batches','read:orders','manage:pos']);
    return {tenantId,actorId:actor.id,password,email};
  };
  const a=await who('default'), b=await who('other');
  const cat=await owner.productCategory.create({data:{tenantId:a.tenantId,name:'示範分類'}});
  const otherCat=await owner.productCategory.create({data:{tenantId:b.tenantId,name:'不應外洩的分類'}});
  const bins=await Promise.all([a,b].map(t=>owner.stockLocation.create({data:{tenantId:t.tenantId,storeId:t.tenantId,code:'A-03',name:'架位 A-03'}})));
  const cutoff=saleExpiryCutoff(), expiry=(days:number)=>new Date(+cutoff+days*86400000);
  type Portion={qty:number;reserved?:number;state?:'RELEASED'|'BLOCKED'|'QUARANTINE'};
  async function fixtureProduct(k:string,name:string,tenant=a, categoryId:string|null=cat.id, stockUnitLabel:string|null='顆') {
    return owner.product.create({data:{tenantId:tenant.tenantId,sku:k,name,categoryId,stockUnitLabel,retailPrice:20,costPrice:10}});
  }
  const product=await fixtureProduct('MIXED','A 綜合庫存藥品'); const blocked=await fixtureProduct('BLOCK','B 封鎖批號');
  const zero=await fixtureProduct('ZERO','C 已知零庫存');const empty=await fixtureProduct('EMPTY','D 待核對未知餘額');
  const near=await fixtureProduct('EXPIRY','E 效期邊界');
  const drift=await fixtureProduct('DRIFT','F 帳差');const negative=await fixtureProduct('NEG','G 負數舊批次');
  // EMPTY simulates a legacy catalog cache pointing at units with no scoped stock capture.
  // This deliberately inconsistent value is owner-fixture data, not an invented physical lot.
  await owner.$transaction(async tx=>{await tx.$queryRaw`SELECT set_config('pharmacy.ledger_writer','2',true)`;
    await tx.product.update({where:{id:empty.id},data:{stockQuantity:85}});});
  const unit=await fixtureProduct('NO-UNIT','H 未知單位',a,null,null);const large=await fixtureProduct('LARGE','I 多庫位');
  const isolated=await fixtureProduct('MIXED','其他租戶品項',b,otherCat.id);
  const sub=await owner.store.create({data:{tenantId:a.tenantId,code:'B',name:'B 店（不可選）'}});
  async function lot(p:typeof product,label:string,days:number,portions:Portion[],opts:{state?:'RELEASED'|'BLOCKED'|'QUARANTINE';offset?:number;store?:string;bin?:string;raw?:number;ledgerOffset?:number}={}){
    const tenantId=p.tenantId,storeId=opts.store??tenantId,stockLocationId=opts.bin??bins[tenantId===a.tenantId?0:1].id;
    const sum=portions.reduce((v,x)=>v+x.qty,0),batchId=randomUUID();
    await owner.$transaction(async tx=>{
      await tx.$queryRaw`SELECT set_config('pharmacy.ledger_writer','2',true)`;
      await tx.product.update({where:{id:p.id},data:{stockQuantity:{increment:sum}}});
      await tx.productBatch.create({data:{id:batchId,tenantId,storeId,productId:p.id,batchNumber:label,expiryDate:expiry(days),costPrice:10,quantity:opts.raw??sum+(opts.offset??0),status:opts.state??'RELEASED'}});
      for(const x of portions){
        const key={tenantId,storeId,productId:p.id,batchId,stockLocationId,disposition:x.state??'RELEASED'};
        await tx.stockBalance.create({data:{...key,quantity:x.qty,reserved:x.reserved??0}});
        const moves=x.qty===0?[1,-1]:[x.qty+(opts.ledgerOffset??0)];
        for(const delta of moves){
          const movement=await tx.inventoryTransaction.create({data:{tenantId,storeId,productId:p.id,stockLocationId,batchId,
            type:delta>0?'IN':'OUT',quantity:delta,sourceType:'SYNTHETIC_OBSERVATION',costPriceAtReceipt:delta>0?10:null}});
          await tx.stockEntry.create({data:{...key,movementId:movement.id,delta}});
        }
      }
    });return batchId;
  }
  await lot(product,'正式庫位混合',12,[{qty:80,reserved:30},{qty:20,state:'QUARANTINE'}]);
  await lot(blocked,'整批封鎖',50,[{qty:100}],{state:'BLOCKED'});
  await lot(zero,'已進貨後全數售出',50,[{qty:0}]);
  await lot(near,'到期當天',-1,[{qty:4}]);await lot(near,'第30日',29,[{qty:7}]);await lot(near,'第31日',30,[{qty:9}]);
  await lot(drift,'帳差',32,[{qty:80}],{offset:20});await lot(negative,'舊負數批次',32,[{qty:0}],{raw:-5});
  await lot(unit,'可辨識數量無單位',50,[{qty:90}]);await lot(isolated,'正式庫位混合',40,[{qty:500}]);
  const otherBin=await owner.stockLocation.create({data:{tenantId:a.tenantId,storeId:sub.id,code:'B-ONLY',name:'跨門市庫位'}});
  // The current tenant+product+batchNumber constraint disallows copying the *same* label
  // to a second store for this product; don't weaken it. Same-label across tenants is legal.
  await lot(product,'同租戶另一店',12,[{qty:99}],{store:sub.id,bin:otherBin.id});
  await lot(blocked,'正式庫位混合',12,[{qty:6}],{store:sub.id,bin:otherBin.id});
  await assert.rejects(owner.$transaction(async tx=>{
    await tx.$queryRaw`SELECT set_config('pharmacy.ledger_writer','2',true)`;
    await tx.productBatch.create({data:{id:randomUUID(),tenantId:a.tenantId,storeId:sub.id,productId:product.id,
      batchNumber:'正式庫位混合',expiryDate:expiry(12),costPrice:10,quantity:0,status:'RELEASED'}});
  }),(err:unknown)=>!!err && typeof err==='object' && 'code' in err && err.code==='P2002');

  // 201 independent positive bands, 201 location IDs. The legacy workspace caps balances at 200.
  const locs=Array.from({length:201},(_,i)=>({id:randomUUID(),tenantId:a.tenantId,storeId:a.tenantId,code:'Z'+String(i).padStart(3,'0'),name:'測試庫位'+i}));
  await owner.stockLocation.createMany({data:locs});
  await owner.$transaction(async tx=>{
    await tx.$queryRaw`SELECT set_config('pharmacy.ledger_writer','2',true)`;
    const scope={tenantId:a.tenantId,storeId:a.tenantId,productId:large.id},batchId=randomUUID();
    await tx.product.update({where:{id:large.id},data:{stockQuantity:201}});
    await tx.productBatch.create({data:{...scope,id:batchId,batchNumber:'201 庫位',expiryDate:expiry(45),quantity:201,costPrice:10,status:'RELEASED'}});
    const movements=locs.map(l=>({...scope,id:randomUUID(),stockLocationId:l.id,batchId,type:'IN',quantity:1,sourceType:'SYNTHETIC_OBSERVATION',costPriceAtReceipt:10}));
    await tx.inventoryTransaction.createMany({data:movements});
    const keys=locs.map(l=>({...scope,batchId,stockLocationId:l.id,disposition:'RELEASED' as const}));
    await tx.stockBalance.createMany({data:keys.map(k=>({...k,quantity:1,reserved:0}))});
    await tx.stockEntry.createMany({data:keys.map((k,i)=>({...k,movementId:movements[i].id,delta:1}))});
  });
  return {...a,otherStoreId:sub.id,categoryId:cat.id,productId:product.id,emptyId:empty.id,cutoff};
}
