// Run after building backend, admin-ui and pos-ui. This runner creates and destroys
// its own PostgreSQL cluster. Business actions go through the two installed SPAs.
const assert = require('node:assert/strict');
const {randomUUID,randomBytes} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {once} = require('node:events');
const {readFileSync} = require('node:fs');
const {createRequire} = require('node:module');
const path = require('node:path');
const root = path.resolve(__dirname,'../..');
const posRequire = createRequire(path.join(root,'pos-ui/package.json'));
const {chromium,expect} = posRequire('@playwright/test');
const docker = (...args) => execFileSync('docker',args,{encoding:'utf8'}).trim();
let owner,db,browser;
const servers=[];
const traces=[];
const stockStates=[];
async function fixture() {
  const {hashPassword} = require('../dist/lib/password');
  const tenant=await db.tenant.create({data:{name:'合成藥局',slug:'default',plan:'pro'}});
  const rights=['manage:pos','register:refund','read:products','read:orders','create:products','update:products','release:product_batches','read:shifts','manage:shifts','read:reports','manage:orders'];
  const role=await db.role.create({data:{tenantId:tenant.id,name:'合成驗收人員'}});
  for(const entry of rights) {
    const [action,resource]=entry.split(':');
    const perm=await db.permission.upsert({where:{action_resource:{action,resource}},create:{action,resource},update:{}});
    await db.rolePermission.create({data:{roleId:role.id,permissionId:perm.id}});
  }
  const password=randomBytes(18).toString('hex');
  const actor=await db.user.create({data:{tenantId:tenant.id,email:'wave2@example.test',passwordHash:await hashPassword(password),
    employeeCode:'WAVE2',fullName:'合成藥師',userRoles:{create:{roleId:role.id}}}});
  await db.customer.create({data:{tenantId:tenant.id,phone:'WALK_IN'}});
  const product=await db.product.create({data:{tenantId:tenant.id,sku:'WAVE2-TEST',name:'合成商品',stockUnitLabel:'片',retailPrice:20,costPrice:9}});
  const location=await db.stockLocation.create({data:{tenantId:tenant.id,storeId:tenant.id,name:'驗收庫位',code:'QA'}});
  await db.shift.create({data:{tenantId:tenant.id,staffId:actor.id}});
  const revision=await db.$transaction(async tx=>{
    const pack=await tx.productPackage.create({data:{tenantId:tenant.id,productId:product.id}});
    const row=await tx.productPackageRevision.create({data:{tenantId:tenant.id,packageId:pack.id,
      revision:1,label:'雙片盒',contents:'二片',unitsPerPackage:2,identifierCount:1,source:'TEST_ONLY',reason:'TEST_ONLY',
      validFrom:new Date('2020-01-01'),actorId:actor.id}});
    await tx.productPackageIdentifier.create({data:{tenantId:tenant.id,revisionId:row.id,namespace:'MANUFACTURER',value:'00002'}});
    return row.id;
  });
  return {actor,password,product,location,revision};
}
async function serve(surface) {
  const express=require('express');
  const {rateLimit}=require('express-rate-limit');
  const app=express();
  // Each synthetic SPA has its own loopback listener and request budget.
  // Apply the limit before both public build assets and forwarded API calls.
  app.use(rateLimit({windowMs:10_000,limit:240,standardHeaders:'draft-8',legacyHeaders:false}));
  const api=require('../dist/app').default;
  app.use((req,res,next)=>req.path.startsWith('/api/')?api(req,res,next):next());
  const dist=path.join(root,surface,'dist');
  app.use(express.static(dist));
  app.get('/{*path}',(req,res)=>res.sendFile(path.join(dist,'index.html')));
  const server=app.listen(0,'127.0.0.1');
  servers.push(server);await once(server,'listening');
  return 'http://127.0.0.1:'+server.address().port;
}
async function setup() {
  const password=randomBytes(24).toString('hex');
  owner=docker('run','--rm','-d','--tmpfs','/var/lib/postgresql/data','-p','127.0.0.1::5432',
    '-e','POSTGRES_USER=test','-e','POSTGRES_DB=wave2_browser','-e','POSTGRES_PASSWORD='+password,'postgres:15');
  assert.match(owner,/^[a-f0-9]{64}$/);
  const port=docker('port',owner,'5432/tcp').match(/^127\.0\.0\.1:(\d+)$/)[1];
  let ready=false;
  for(let i=0;i<60;i++){
    try{docker('exec',owner,'pg_isready','-h','127.0.0.1','-U','test');ready=true;break;}
    catch{await new Promise(r=>setTimeout(r,500));}
  }
  assert(ready);
  Object.assign(process.env,{NODE_ENV:'test',DATABASE_URL:'postgresql://test:'+password+'@127.0.0.1:'+port+'/wave2_browser',
    JWT_ACCESS_SECRET:randomBytes(36).toString('hex'),JWT_REFRESH_SECRET:randomBytes(36).toString('hex'),
    PHARMACY_FINANCE_PROFILE:'TEST_ONLY_V1',PHARMACY_RETURN_RELEASE_POLICY:'TEST_ONLY_D05_V1'});
  execFileSync(process.execPath,[require.resolve('prisma/build/index.js'),'migrate','deploy'],{cwd:path.join(root,'backend'),stdio:'pipe'});
  const {PrismaClient}=require('@prisma/client');
  const ownerUrl = process.env.DATABASE_URL;
  db = new PrismaClient({ datasourceUrl: ownerUrl });
  assert.equal(await db.tenant.count(),0);
  const runtimePassword = randomBytes(24).toString('hex');
  const roles = path.join(root, 'backend/prisma/roles');
  for (const script of ['local-compose-login.sql', 'runtime-grants.sql', 'activate-inventory-ledger.sql']) {
    execFileSync('docker', ['exec', '-i', '-e', 'PHARMACY_RUNTIME_PASSWORD=' + runtimePassword, owner,
      'psql', '-Xq', '-U', 'test', '-d', 'wave2_browser', '-v', 'ON_ERROR_STOP=1', '-v', 'runtime_role=pharmacy_runtime'],
      { input: readFileSync(path.join(roles, script)), stdio: ['pipe','pipe','pipe'] });
  }
  const runtime = new URL(ownerUrl);
  runtime.username = 'pharmacy_runtime';
  runtime.password = runtimePassword;
  process.env.DATABASE_URL = runtime.href;
  const { assertRuntimeRole } = require('../dist/platform/access/runtime-role');
  await assertRuntimeRole(require('../dist/lib/prisma').basePrisma);
}
async function run() {
  await setup();
  const f=await fixture();
  const adminOrigin=await serve('admin-ui'),posOrigin=await serve('pos-ui');
  browser=await chromium.launch({channel:process.env.CHROME_CHANNEL || 'chrome',headless:true});
  const admin=await browser.newPage(),pos=await browser.newPage();
  for(const page of [admin,pos]){
    page.setDefaultTimeout(9000);
    page.on('pageerror',e=>traces.push('page: '+e.message));
    page.on('response',async r=>{if(r.status()>=400 && r.url().includes('/api/'))traces.push([r.status(),new URL(r.url()).pathname,(await r.text().catch(()=>'' )).slice(0,300)]);});
  }
  await admin.goto(adminOrigin+'/login');
  await admin.locator('#login-email').fill(f.actor.email);await admin.locator('#login-password').fill(f.password);
  await admin.locator('button[type=submit]').click();
  await admin.getByRole('link',{name:'庫存過帳'}).click();
  await admin.getByLabel('商品',{exact:true}).selectOption(f.product.id);
  const action=admin.getByLabel('作業',{exact:true});
  async function choose(label){await action.selectOption({label});}
  async function post(label,resource){
    const response=admin.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/inventory/operations/'+resource));
    await admin.getByRole('button',{name:label,exact:true}).click();
    const r=await response;const json=await r.json();assert(r.ok(),JSON.stringify(json));assert(json.data.commandId);
    await expect(admin.getByRole('status').filter({hasText:json.data.id})).toBeVisible();
    return json.data.id;
  }
  async function stock(stage,physical,eligible,quarantine) {
    const rows=await db.stockBalance.findMany({where:{productId:f.product.id}});
    const sum=rows.reduce((a,b)=>a+b.quantity,0);
    const released=rows.filter(b=>b.disposition==='RELEASED').reduce((a,b)=>a+b.quantity-b.reserved,0);
    const hold=rows.filter(b=>b.disposition==='QUARANTINE').reduce((a,b)=>a+b.quantity,0);
    assert.deepEqual([sum,released,hold],[physical,eligible,quarantine]);
    assert.equal((await db.product.findUniqueOrThrow({where:{id:f.product.id}})).stockQuantity,sum);
    stockStates.push({stage,physical,eligible,quarantine});
  }
  await choose('建立訂購行');await admin.getByLabel('庫位',{exact:true}).selectOption(f.location.id);
  await admin.getByLabel('訂購數量').fill('10');const line=await post('建立訂購行','purchase-lines');
  async function receive(n,released,hold,cost,revision) {
    await choose('核准到貨分配');await admin.getByLabel('訂購行',{exact:true}).selectOption(line);
    for(const [label,value] of Object.entries({'來源單號與版本':revision,'批號':'WAVE2-LOT','有效期限':'2099-01-01','本次實收單位成本':cost,'本次到貨':n,'合格放行':released,'驗收隔離':hold}))await admin.getByLabel(label,{exact:true}).fill(String(value));
    await admin.getByLabel('按已核對包裝收貨').check();
    await admin.getByLabel('包裝版本',{exact:true}).selectOption(f.revision);
    await admin.getByLabel('實到包數').fill('1');
    const approval=await post('核准到貨分配','receipt-approvals');
    assert.deepEqual(await db.receiptApproval.findUniqueOrThrow({where:{id:approval},select:{packageRevisionId:true,packageCount:true,unitsPerPackage:true,stockUnitAtReceipt:true}}),
      {packageRevisionId:f.revision,packageCount:1,unitsPerPackage:2,stockUnitAtReceipt:'片'});
    await choose('收貨過帳');await admin.getByLabel('已核准到貨').selectOption(approval);await post('收貨過帳','deliveries');
  }
  await require('./receiving-draft-stock-browser.cjs')({admin,adminOrigin,expect,post,f,line});
  await stock('第一次收貨',8,7,1);
  await pos.goto(posOrigin+'/login');await pos.getByTestId('login-employee-code-input').fill('WAVE2');
  await pos.getByTestId('login-submit-button').click();
  for(let i=0;i<3;i++)await pos.getByTestId('product-card-'+f.product.id).click();
  await pos.getByRole('button',{name:'拆單',exact:true}).click();
  const split = pos.getByRole('dialog',{name:'拆單付款'});
  await split.getByLabel('第 1 筆付款金額').fill('20');
  await split.getByRole('button',{name:'加入第二付款方式'}).click();
  const refused = pos.waitForResponse(r=>r.request().method()==='POST' && r.url().endsWith('/pos/checkout'));
  await split.getByRole('button',{name:'確認付款'}).click();
  const refusal = await refused;
  assert.equal(refusal.status(),422);
  assert.equal((await refusal.json()).error.code,'REFUND_SPLIT_TENDER_UNSUPPORTED');
  const deniedIntent = refusal.request().postDataJSON();
  assert.deepEqual(deniedIntent.payments.map(p=>[p.method,p.amount]),[['CASH',20],['CARD',40]]);
  await expect(pos.getByText('拆單付款遭拒，購物車已保留。請選擇單一付款方式重新結帳。')).toBeVisible();
  await expect(pos.getByTestId('checkout-recovery')).toHaveCount(0);
  assert.equal(await db.order.count(),0);
  assert.equal(await db.orderPayment.count(),0);
  assert.equal(await db.checkoutCommand.count({where:{commandId:deniedIntent.commandId}}),0);
  await stock('拆單拒絕',8,7,1);
  await pos.getByTestId('cart-checkout-button').click();await pos.getByTestId('payment-tendered-input').fill('60');
  const paid=pos.waitForResponse(r=>r.request().method()==='POST' && r.url().endsWith('/pos/checkout'));
  await pos.getByTestId('payment-confirm-button').click();
  const paidResponse=await paid;
  const singleIntent=paidResponse.request().postDataJSON();
  assert.notEqual(singleIntent.commandId,deniedIntent.commandId);
  assert.deepEqual(singleIntent.cartItems,deniedIntent.cartItems);
  const sale=(await paidResponse.json()).data;assert(sale?.orderNumber);await expect(pos.getByTestId('receipt-modal')).toBeVisible();
  await pos.getByTestId('receipt-next-button').click(); await stock('銷售',5,4,1);
  await receive(2,2,0,'12','DELIVERY-B/1');await stock('第二次同批收貨',7,6,1);
  const layers=await db.receiptCostLayer.findMany({where:{productId:f.product.id}});
  assert.deepEqual(layers.map(x=>[x.quantity,x.unitCost.toString()]).sort(),[[2,'12'],[8,'10']]);assert.equal(new Set(layers.map(l=>l.batchId)).size,1);
  await pos.getByRole('button',{name:'📋 訂單 (F7)'}).click();await pos.getByText(sale.orderNumber,{exact:true}).click();
  await pos.getByRole('button',{name:'退款此訂單'}).click();await pos.getByRole('button',{name:'部分退款',exact:true}).click();
  for(const field of ['商品明細','原付款'])await pos.getByLabel(field,{exact:true}).selectOption({index:1});
  await pos.getByLabel('退款數量').fill('1');await pos.getByLabel('退款金額').fill('20');await pos.getByLabel('部分退款原因').fill('合成交易退款');
  await pos.getByRole('button',{name:'登記部分退款'}).click();await expect(pos.getByRole('status').filter({hasText:'已登記退款 20 元'})).toBeVisible();
  await stock('部分退款',7,6,1);
  await admin.getByLabel('篩選原訂單 ID').fill(sale.id || sale.orderId);await admin.getByRole('button',{name:'查詢出庫明細'}).click();
  await choose('實物退回隔離');await admin.getByLabel('原銷售出庫').selectOption({index:1});
  await admin.getByLabel('庫位',{exact:true}).selectOption(f.location.id);await admin.getByLabel('實際辨識批號').selectOption(layers[0].batchId);
  await admin.getByLabel('處理數量').fill('1');await admin.getByLabel('退回原因').fill('已收到一件');const returned=await post('實物退回隔離','returns');
  await stock('退回隔離',8,6,2);
  await choose('檢查放行');await admin.getByLabel('待檢退回').selectOption(returned);await admin.getByLabel('處理數量').fill('1');
  await admin.getByLabel('檢查結果與放行理由').fill('隔離測試檢查通過');await post('檢查放行','return-releases');await stock('授權放行',8,7,1);
  await admin.goto(adminOrigin+'/shifts');await admin.getByRole('button',{name:'日結報表',exact:true}).click();
  const day=admin.getByRole('region',{name:'營業日逐筆對帳'});
  await expect(day).toContainText('淨現金 40 元');
  admin.once('dialog',d=>d.accept());await day.getByRole('button',{name:'確認逐筆日結'}).click();await expect(day).toContainText('確認日結。');
  const closed=await db.storeDayClose.findFirstOrThrow({where:{tenantId:f.actor.tenantId}});
  assert.deepEqual([closed.snapshot.paid,closed.snapshot.refunded,closed.snapshot.netCash],['60','20','40']);
  assert.equal(closed.snapshot.events.length,2);await admin.reload();await admin.getByRole('button',{name:'日結報表',exact:true}).click();await expect(day).toContainText('確認日結。');
  const unknownDate='2001-02-03';
  await db.order.create({data:{tenantId:f.actor.tenantId,customerId:sale.customerId,status:'completed',paymentStatus:'partially_refunded',
    businessDate:new Date(unknownDate),totalAmount:'60',payments:{create:{tenantId:f.actor.tenantId,method:'CASH',amount:'60'}}}});
  await day.getByLabel('台北營業日').fill(unknownDate);
  await expect(day).toContainText('淨現金 待核對');
  await expect(day.getByRole('button',{name:'確認逐筆日結'})).toBeDisabled();
  const movements = await db.inventoryTransaction.findMany({where:{productId:f.product.id},select:{writerGeneration:true}});
  assert.ok(movements.length > 0 && movements.every(row => row.writerGeneration === 2));
  await require('./stock-ledger-replay-browser.cjs')({admin,adminOrigin,db,f,expect});
  console.log(JSON.stringify({status:'PASS',runtimeRole:'pharmacy_runtime',writerGeneration:2,stockStates,costs:layers.map(l=>l.unitCost.toString()),netCash:closed.snapshot.netCash,events:closed.snapshot.events.length}));
}
run().catch(async e=>{ for(const context of browser?.contexts() ?? [])for(const page of context.pages())console.error(page.url(), (await page.locator('body').innerText().catch(()=> '')).slice(-2100)); console.error(e.stack,traces);process.exitCode=1;}).finally(async()=>{
  await browser?.close();for (const s of servers){s.closeAllConnections();await new Promise(r=>s.close(r));}
  await db?.$disconnect();if(db)await require('../dist/lib/prisma').basePrisma.$disconnect();
  if(owner)docker('stop',owner);
});
