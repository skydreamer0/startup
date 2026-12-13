import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PrismaClient} from '@prisma/client';
import request from 'supertest';
import app from '../src/app';
import {basePrisma} from '../src/lib/prisma';
import {verifyReadContracts} from './timezone-read-contracts';
import {hashPassword} from '../src/lib/password';

const [nodeZone,dbZone]=process.argv.slice(2);
const zones=['UTC','Asia/Taipei','America/Los_Angeles'];
assert(zones.includes(nodeZone)&&zones.includes(dbZone));
assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone,nodeZone);
const ownerURL=new URL(process.env.MATRIX_OWNER_URL!), appURL=new URL(process.env.DATABASE_URL!);
for(const url of [appURL,ownerURL]) {
  assert.equal(url.hostname,'localhost'); assert.match(url.pathname,/^\/rc2_tz_[0-2][0-2]$/);
  assert.match(url.searchParams.get('host')||'',/\/phrc-[A-Za-z0-9]+\/tzmatrix$/);
  assert.equal(url.searchParams.get('connection_limit'),'1');
}
assert.equal(appURL.pathname,ownerURL.pathname); assert.equal(appURL.search,ownerURL.search);
assert.equal(ownerURL.username,'fixture_owner');assert.equal(appURL.username,'tz_runtime');
const owner=new PrismaClient({datasourceUrl:ownerURL.href});
const bounds=[
  // Each number is distinct so shifting a boundary cannot accidentally preserve totals.
  ['2023-12-31T15:59:59.999Z',null,1],['2023-12-31T16:00:00Z',null,2],
  ['2024-01-31T15:59:59.999Z',null,4],['2024-01-31T16:00:00Z',null,8],
  ['2024-02-29T15:59:59.999Z',null,16],['2024-02-29T16:00:00Z',null,32],
  ['2024-03-10T10:00:00Z',null,64],['2024-11-03T08:30:00Z',null,128],['2024-11-03T09:30:00Z',null,256],
  // Independent business date overrides insertion time on a posted order.
  ['2024-02-29T16:00:00Z','2024-02-29',512],
] as const;
const expected:Record<string,number>={'2023-12':1,'2024-01':6,'2024-02':536,'2024-03':96,'2024-11':384};

async function run(){
 const tenant=await owner.tenant.create({data:{slug:'default',name:'Synthetic timezone only', plan:'pro'}});
 const role=await owner.role.create({data:{name:'Synthetic reports',tenantId:tenant.id}});
 for(const [action,resource] of [['read','reports'],['read','orders'],['read','shifts'],['manage','shifts'],['manage','pos']]){
   const p=await owner.permission.upsert({where:{action_resource:{action,resource}}, create:{action,resource},update:{}});
   await owner.rolePermission.create({data:{permissionId:p.id,roleId:role.id}});
 }
 const password=randomUUID(), email='reports@fixture.invalid';
 const staff=await owner.user.create({data:{email,passwordHash:await hashPassword(password),tenantId:tenant.id,fullName:'Synthetic reports',
   userRoles:{create:{roleId:role.id}}}});
 const cust=await owner.customer.create({data:{tenantId:tenant.id}});
 const prod=await owner.product.create({data:{tenantId:tenant.id,sku:'TZ',name:'TZ',retailPrice:1,costPrice:0.25}});
 for(const [iso,businessDate,q] of bounds){
   const order=await owner.order.create({data:{tenantId:tenant.id,customerId:cust.id,status:'completed',paymentStatus:'paid',
      totalAmount:q,createdAt:new Date(iso),businessDate:businessDate?new Date(businessDate+'T00:00Z'):null}});
   await owner.orderItem.create({data:{orderId:order.id,productId:prod.id,quantity:q,unitPrice:1}});
 }
 // Read the connection setting set for this database; additionally verify the exact application PID after HTTP.
 const session=()=>basePrisma.$queryRaw<{zone:string,pid:number,role:string,local:boolean}[]>`SELECT current_setting('TimeZone') AS zone,pg_backend_pid() AS pid,current_user::text AS role,inet_client_addr() IS NULL AS local`;
 const [s]=await session();assert.equal(s.zone,dbZone);assert.equal(s.role,'tz_runtime');assert.equal(s.local,true);
 const login=await request(app).post('/api/v1/admin/auth/login').send({email,password}).expect(200);
 const get=async(path:string,month:string)=>(await request(app).get('/api/v1/admin/reports/'+path).query({period:month})
   .set('Authorization','Bearer '+login.body.data.accessToken).expect(200)).body.data;
 const obs=[];
 for(const [m,want] of Object.entries(expected)){
   const margin=await get('margin',m), rank=await get('sales-ranking',m),cash=await get('cashflow',m);
   const got=[margin.summary.totalRevenue,margin.summary.totalCogs,rank.topProducts[0]?.quantity??0,cash.operatingInflows];
   const oracle=[want,want*0.25,want,want];
   obs.push({month:m,expected:oracle,actual:got,pass:got.every((x,i)=>x===oracle[i])});
 }
 const {shiftId,...readContracts}=await verifyReadContracts(owner,tenant.id,cust.id,staff.id,login.body.data.accessToken);
 const browser=process.env.MATRIX_BROWSER ? await (await import('./timezone-report-browser.mjs')).checkReportBrowser(app,email,password,process.env.MATRIX_BROWSER,shiftId) : undefined;
 let stock;
 if(process.env.MATRIX_STOCK==='yes'){
   const moduleName='./timezone-stock-cell.ts'; // Supplied by the independent stock candidate, never a silent fallback.
   stock=await (await import(moduleName)).verifyStockTimeCell({owner,basePrisma,nodeZone,dbZone});
 }
 const [after]=await session();assert.deepEqual(after,s);
 console.log('TZ_CELL '+JSON.stringify({nodeZone,dbZone,observed:s.zone,pid:s.pid,role:s.role,observations:obs,readContracts,browser,stock,passed:obs.every(o=>o.pass)&&(!browser||browser.passed)}));
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await basePrisma.$disconnect();await owner.$disconnect()});
