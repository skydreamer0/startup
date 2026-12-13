// Private active-mode setup for runtime-hold-native.mjs. Never run in the
// read-only application's process. No caller-supplied host, route or role.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename } from 'node:path';

assert.equal(process.argv.length,2);
assert(process.getuid?.()>0);
assert.equal(process.env.NODE_ENV,'test');
assert.equal(process.env.PHARMACY_FINANCE_PROFILE,'TEST_ONLY_V1');
assert(!Object.keys(process.env).some(key=>key.startsWith('PG')||key.startsWith('PHARMACY_RECOVERY_')));
const state=JSON.parse(readFileSync(0,'utf8'));
const {pid,mode,nonce,dir,operator,receiver,checkout,stockLocationId,refundId}=state;
assert.equal(pid,process.ppid);
assert(['post','verify'].includes(mode));
assert.match(nonce,/^[0-9a-f]{64}$/);
assert.match(dir,/^\/[\w./-]+$/);
assert(!dir.split('/').includes('..'));
assert.match(basename(dir),/^ar21-wire-[a-zA-Z0-9]{6}$/);
assert.equal(dir,process.env.HOME);
assert.equal(dir,process.env.TMPDIR);
assert.equal(statSync(dir).mode&0o777,0o700);
assert.equal(statSync(dir).uid,process.getuid());
assert.equal(process.env.DATABASE_URL,
  'postgresql://test_recovery_poster@localhost/test_recovery_wiring?host='+encodeURIComponent(dir)+'&connection_limit=2');
for (const user of [operator,receiver]) {
  assert.match(user.email,/^[a-z-]+@example\.test$/);
  assert.equal(user.tenantId,operator.tenantId);
}
assert.notEqual(operator.id,receiver.id);
assert.equal(checkout.payloadVersion,2);
assert.equal(checkout.cartItems.length,1);
const [{productId,quantity,packageCount}]=checkout.cartItems;
assert.deepEqual([quantity,packageCount],[3,1]);

process.env.JWT_ACCESS_SECRET=randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET=randomBytes(32).toString('hex');
const require=createRequire(new URL('../../backend/package.json',import.meta.url));
const {basePrisma}=require('./src/lib/prisma.ts');
const {assertRuntimeRole}=require('./src/platform/access/runtime-role.ts');
const {prepareRecoveryRuntime}=require('./src/platform/recovery/runtime-hold.ts');
const {signAccessToken}=require('./src/lib/jwt.ts');
const {createApp}=require('./src/app.ts');
const token=user=>signAccessToken({userId:user.id,email:user.email,tenantId:user.tenantId});
let server,report;
try {
  const [db]=await basePrisma.$queryRaw`SELECT current_database()::text AS db,current_user::text AS actor,
    current_setting('listen_addresses')='' AND inet_client_addr() IS NULL AS local,
    current_setting('unix_socket_directories') AS socket,pg_get_userbyid(datdba)::text AS owner,
    shobj_description(oid,'pg_database') IS NULL AS unmarked
    FROM pg_database WHERE datname=current_database()`;
  assert.deepEqual(db,{db:'test_recovery_wiring',actor:'test_recovery_poster',local:true,socket:dir,
    owner:'test_owner',unmarked:true});
  await assertRuntimeRole(basePrisma);
  const active=await prepareRecoveryRuntime(basePrisma,{});
  assert.equal(active.mode,'ACTIVE');
  server=createApp(active).listen(0,'127.0.0.1');
  await once(server,'listening');
  const endpoint='http://127.0.0.1:'+server.address().port+'/api/v1/admin';
  const cashier=token(operator),stock=token(receiver);
  async function call(path,auth,status,data) {
    const response=await fetch(endpoint+path,{method:data?'POST':'GET',redirect:'error',
      headers:{'content-type':'application/json',authorization:'Bearer '+auth},
      signal:AbortSignal.timeout(5000),body:data?JSON.stringify(data):undefined});
    const json=await response.json();
    assert.equal(response.status,status,JSON.stringify([path,response.status,json.error?.code]));
    if(status===503) {
      assert.equal(json.success,false);
      assert.equal(json.error.code,'COMMAND_UNKNOWN');
      assert.equal(json.error.command.outcomeStatus,'UNKNOWN');
      assert(!Object.hasOwn(json,'data'));
      return;
    }
    assert.equal(json.success,true);
    assert(!Object.hasOwn(json,'error'));
    return json.data;
  }
  const packagePath='/pos/package-checkouts', refundPath='/pos/refund-commands';
  if (mode==='post') {
    // The receiver's synthetic role is limited to the three inventory operations.
    const op=(action,body)=>call('/inventory/operations/'+action,stock,200,{commandId:randomUUID(),...body});
    const line=await op('purchase-lines',{productId,stockLocationId,orderedQuantity:6});
    const approval=await op('receipt-approvals',{purchaseLineId:line.id,lineRevision:line.revision,
      batchNumber:'RECOVERY-PACK',expiryDate:'2099-01-01T00:00:00.000Z',unitCost:'10.0001',
      delivered:6,released:6,rejected:0,quarantined:0,pending:0,sourceRevision:'SYNTHETIC-'+randomUUID()});
    const delivery=await op('deliveries',{approvalId:approval.id});
    assert(delivery.movementId);
    const sale=await call(packagePath,cashier,201,checkout);
    assert.deepEqual([sale.items.length,sale.payments.length,sale.items[0].productId,sale.items[0].quantity,
      sale.salesStaffId,sale.shiftId,sale.tenantId,sale.customerId,sale.paymentMethod],
      [1,1,productId,3,operator.id,checkout.shiftId,operator.tenantId,checkout.customerId,'CASH']);
    const options=await call('/pos/orders/'+sale.id+'/refund-options',cashier,200);
    assert.deepEqual([options.policyVersion,options.revision,options.lines.length,options.payments.length,
      options.lines[0].remainingQuantity,options.lines[0].remainingAmount,options.lines[0].orderItemId,
      options.payments[0].paymentId],['TEST_ONLY_V1',0,1,1,'3','60',sale.items[0].id,sale.payments[0].id]);
    const request={commandId:refundId,payloadVersion:2,expectedRevision:0,orderId:sale.id,
      orderItemId:sale.items[0].id,paymentId:sale.payments[0].id,amount:'20',quantity:'1',
      policyVersion:options.policyVersion,reason:'Synthetic partial refund before recovery'};
    const refund=await call(refundPath,cashier,201,request);
    const original=await call(packagePath+'/'+checkout.commandId,cashier,200);
    assert.deepEqual(original.result,sale);
    assert.deepEqual(await call(refundPath+'/'+refundId,cashier,200),refund);
    // Put the incomplete refund on a separate paid order. Reconciliation
    // examines every SALE_REFUND command on a given order, including orphans.
    const control=await call(packagePath,cashier,201,{...checkout,commandId:randomUUID()});
    assert.notEqual(control.id,sale.id);
    assert.deepEqual([control.items.length,control.payments.length,control.items[0].productId,
      control.items[0].quantity,control.shiftId,control.salesStaffId],[1,1,productId,3,checkout.shiftId,operator.id]);
    const remaining=await call('/pos/orders/'+control.id+'/refund-options',cashier,200);
    assert.deepEqual([remaining.policyVersion,remaining.revision,remaining.lines[0].remainingQuantity,
      remaining.lines[0].remainingAmount,remaining.lines[0].orderItemId,remaining.payments[0].paymentId],
      ['TEST_ONLY_V1',0,'3','60',control.items[0].id,control.payments[0].id]);
    report={original,request,refund,control};
  } else {
    const {original,request,refund,absentProof,missing}=state;
    const absentFact=missing.commandId;
    assert.notEqual(missing.orderId,request.orderId);
    assert.equal(original.commandId,checkout.commandId);
    assert.equal(request.commandId,refundId);
    // Confirm both successful replays and the two independent evidence gaps
    // while the application is still ACTIVE. A HOLD rejection cannot satisfy this.
    assert.deepEqual(await call(packagePath+'/'+checkout.commandId,cashier,200),original);
    assert.deepEqual(await call(refundPath+'/'+refundId,cashier,200),refund);
    assert.deepEqual(await call(packagePath,cashier,201,checkout),original.result);
    assert.deepEqual(await call(refundPath,cashier,201,request),refund);
    await call(packagePath+'/'+absentProof,cashier,503);
    await call(packagePath,cashier,503,{...checkout,commandId:absentProof});
    assert.deepEqual(await call(refundPath+'/'+absentFact,cashier,200),{status:'UNKNOWN',commandId:absentFact});
    await call(refundPath,cashier,503,missing);
    report={activeReceipts:2,activeReplays:2,orphanPackage:503,orphanRefund:'UNKNOWN',orphanPosts:2};
  }
} finally {
  if (server) await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  await basePrisma.$disconnect();
}
console.log('AR21_FIXTURE '+JSON.stringify({nonce,mode,report}));
