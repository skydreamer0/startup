// Run only against the disposable hosted kit created by local-release-compose-ci.sh.
// No injected browser token/storage, no seeded grants or stock, no intercepted response.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID as id} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFile,realpath,stat,lstat} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve,join} from 'node:path';
const [release,storefile,keys,socket,pwPackage,dbid]=process.argv.slice(2),origin='http://127.0.0.1:18770';
assert.equal(process.env.GITHUB_REPOSITORY,'skydreamer0/startup');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
assert.equal(process.env.GITHUB_EVENT_NAME,'workflow_dispatch');assert.equal(process.env.RUNNER_OS,'Linux');
const tmp=await realpath(process.env.RUNNER_TEMP),cwd=await realpath(process.cwd());
assert(cwd.startsWith(tmp+'/phrc.')&&/\/extracted\/pharmacy-rc1-[a-f0-9]{40}\/systems\/enterprise-admin$/.test(cwd));
const priv=cwd.split('/extracted/')[0]+'/private';
assert.equal(await realpath(storefile),priv+'/store.json');assert.equal(await realpath(keys),priv+'/keys.json');
assert.equal((await stat(storefile)).mode&0o777,0o600);assert.match(dbid,/^[a-f0-9]{64}$/);assert.equal(release,'scripts/recovery/local-release.mjs');
assert.equal(await realpath(pwPackage),join(await realpath(process.env.GITHUB_WORKSPACE),'systems/enterprise-admin/pos-ui/package.json'));
const store=JSON.parse(await readFile(storefile,'utf8')),t=store.tenantId,location=store.locationId??id(),pg=['--host','unix://'+socket];
const docker=(args,input)=>execFileSync('docker',[...pg,...args],{encoding:'utf8',input,timeout:30000,stdio:['pipe','pipe','pipe']});
assert.equal(docker(['inspect','-f','{{index .Config.Labels "com.docker.compose.project"}}/{{index .Config.Labels "com.docker.compose.service"}}/{{.State.Running}}',dbid]).trim(),'pharmacy-rc1/postgres/true');
const sql=(args,input)=>docker(['exec','-i',dbid,'psql','-Xq','-v','ON_ERROR_STOP=1','-U','admin','-d','enterprise_admin',...args],input);
const opera=(cmd,body)=>JSON.parse(execFileSync(process.execPath,[resolve(release),cmd,keys,socket],
 {encoding:'utf8',input:JSON.stringify(body),timeout:60000,stdio:['pipe','pipe','pipe']})).status;
const mk=(profile,name)=>{const userId=id();return {tenantId:t,storeId:t,readerId:store.adminId,userId,operationId:id(),email:name+'@example.test',
 password:randomBytes(32).toString('base64url'),fullName:'Synthetic '+name,profile,reason:'Hosted cashier acceptance',confirmation:'ENROLL:'+t+':'+userId+':'+profile};};
const clerk=mk('CASHIER','browser-clerk'),manager=mk('SUPERVISOR','browser-supervisor');
const {chromium}=createRequire(pwPackage)('@playwright/test');
async function regularFile(path){try{return (await lstat(path)).isFile();}catch(e){if(e.code==='ENOENT')return false;throw e;}}
const policyFiles=await Promise.all(['scripts/recovery/appoint-store-policy-officer.sql','backend/prisma/migrations/20261207010000_store_trial_policy/migration.sql',
  'admin-ui/src/pages/StorePolicyPage.tsx'].map(regularFile));
assert(policyFiles.every(v=>v===policyFiles[0]),'Incomplete formal store policy kit');
const formal=policyFiles[0];
let browser,stage='initialize';
try{
 sql(['-v','tenant_id='+t,'-v','store_id='+t,'-v','location_id='+location,'-v','location_code=QA','-v','location_name=Synthetic shelf'],await readFile('scripts/recovery/provision-first-location.sql'));
 assert.equal(opera('enroll-operator',clerk),'ENROLLED');assert.equal(opera('enroll-operator',manager),'ENROLLED');
 if(formal){stage='synthetic-policy/officer-appointment';
 sql(['-v','tenant_id='+t,'-v','store_id='+t,'-v','actor_id='+manager.userId,'-v','operation_id='+id(),
   '-v','expected_office=NONE','-v','new_office=OWNER','-v','reason=isolated hosted browser acceptance'],await readFile('scripts/recovery/appoint-store-policy-officer.sql'));}
 browser=await chromium.launch({channel:'chrome',headless:true});const admin=await browser.newPage();admin.setDefaultTimeout(12000);
 stage='supervisor/browser-login';await admin.goto(origin+'/login');
 await admin.locator('#login-email').fill(manager.email);await admin.locator('#login-password').fill(manager.password);
 const auth=admin.waitForResponse(r=>r.url()===origin+'/api/v1/admin/auth/login'&&r.request().method()==='POST');
 await admin.locator('#login-submit').click();const signed=await auth;assert.equal(signed.status(),200);
 const token=(await signed.json()).data.accessToken;
 const readManager=async path=>{const r=await fetch(origin+'/api/v1/admin'+path,{headers:{Origin:origin,Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(12000)});assert.equal(r.status,200);return (await r.json()).data;};
 let policyVersion=null;
 if(formal){stage='synthetic-policy/owner-approval';
 await admin.goto(origin+'/store-policy');await admin.getByLabel('本次異動原因').fill('Isolated hosted synthetic policy proposal');
 await admin.getByRole('button',{name:'儲存為新提案'}).click();
 const activate=admin.getByRole('button',{name:/核准並啟用/});await activate.waitFor();
 await admin.getByLabel('本次異動原因').fill('Isolated hosted synthetic owner approval');await activate.click();
 await admin.getByText(/^已啟用：/).waitFor();const policy=await readManager('/organization/operating-policy');
 assert.match(policy.active.id,/^[0-9a-f-]{36}$/);policyVersion='RC1:'+policy.active.id;}
 // Precondition only: authorized supervisor through actual normal stock/shift APIs, never SQL ledger fixtures.
 const post=async(path,data)=>{
   const r=await fetch(origin+'/api/v1/admin'+path,{method:'POST',headers:{'Content-Type':'application/json',Origin:origin,Authorization:'Bearer '+token},body:JSON.stringify(data),redirect:'error',signal:AbortSignal.timeout(12000)});
   if(!r.ok){stage+=' ['+path+': HTTP '+r.status+']';throw Error('Setup rejected');}return (await r.json()).data;
 };
 stage='synthetic-stock/create-product';const prod=await post('/inventory/products',{sku:'SYN-POS',name:'Synthetic operator item',costPrice:5,retailPrice:20});
 const stock=(path,attrs)=>post('/inventory/operations/'+path,{commandId:id(),...attrs});
 stage='synthetic-stock/purchase';const order=await stock('purchase-lines',{productId:prod.id,stockLocationId:location,orderedQuantity:2});
 stage='synthetic-stock/approval';const approved=await stock('receipt-approvals',{purchaseLineId:order.id,lineRevision:1,batchNumber:'QA-01',expiryDate:'2099-01-01T00:00:00.000Z',
  sourceRevision:'SYNTHETIC-1',unitCost:'5',delivered:2,released:2,quarantined:0,pending:0,rejected:0});
 stage='synthetic-stock/post-delivery';await stock('deliveries',{approvalId:approved.id});stage='synthetic-store/assign-distinct-cashier-drawer';const drawer=await post('/shifts',{staffId:clerk.userId,openingCash:0});
 const pos=await browser.newPage();pos.setDefaultTimeout(12000);
 async function credentials(expected){await pos.waitForURL(origin+'/pos/login');await pos.getByRole('button',{name:'門市帳號密碼登入'}).click();
   await pos.getByPlaceholder('電子信箱').fill(clerk.email);await pos.getByLabel('密碼',{exact:true}).fill(clerk.password);
   const auth=pos.waitForResponse(r=>r.url()===origin+'/api/v1/admin/auth/login'&&r.request().method()==='POST');
   await pos.getByTestId('login-submit-button').click();assert.equal((await auth).status(),expected);}
 stage='cashier/typed-login';await pos.goto(origin+'/pos/');await credentials(200);await pos.waitForURL(origin+'/pos/');
 stage='cashier/sale';await pos.getByTestId('product-card-'+prod.id).click();await pos.getByTestId('cart-checkout-button').click();
 await pos.getByTestId('payment-tendered-input').fill('20');
 const paid=pos.waitForResponse(r=>r.url()===origin+'/api/v1/admin/pos/checkout'&&r.request().method()==='POST');
 await pos.getByTestId('payment-confirm-button').click();const settled=await paid;assert.equal(settled.status(),201);const sale=(await settled.json()).data;
 assert.equal(Number(sale.totalAmount),20);assert.equal(settled.request().postDataJSON().shiftId,drawer.id);
 assert.match(sale.orderNumber,/^POS-\d{8}-\d{5}$/);await pos.getByTestId('receipt-modal').waitFor();
 if(formal){stage='persisted-sale/approved-policy';const original=await readManager('/pos/refund-original?orderNumber='+encodeURIComponent(sale.orderNumber));
  assert.equal(original.id,sale.id);assert.equal(original.financePolicyVersion,policyVersion);assert.equal(Number(original.totalAmount),20);}
 stage='cashier/suspension';const {email,fullName,password,...rev}=clerk;
 Object.assign(rev,{operationId:id(),reason:'Hosted cashier suspension',confirmation:'SUSPEND:'+t+':'+clerk.userId+':'+clerk.profile});
 assert.equal(opera('suspend-operator',rev),'SUSPENDED');
 // The same browser retains its original token. Natural POS startup issues protected requests; no bearer is injected.
 const denied=pos.waitForResponse(r=>r.url().startsWith(origin+'/api/v1/admin/')&&r.status()===401);
 await pos.reload();await denied;await pos.waitForURL(origin+'/pos/login');
 stage='suspended/typed-login';await credentials(401);await pos.getByRole('alert').waitFor();
 assert.equal(new URL(pos.url()).pathname,'/pos/login');
 console.log('Browser PASS: fresh installed-kit password-only cashier typed credentials at /pos/, posted one 20 TWD sale and viewed its receipt; same live browser denied after suspension and typed re-login refused.');
 console.log(formal?'Formal policy: synthetic store owner approved through Admin before this sale; no TEST_ONLY.':'Legacy kit: no formal-policy module shipped or exercised; this is NOT formal-policy acceptance.');
}catch(error){
 // Never print Playwright input actions or browser console: they may contain the ephemeral password.
 throw new Error('Installed cashier browser check failed at '+stage+' ('+(error?.name==='AssertionError'?'assertion':'interaction')+')');
}finally{await browser?.close();}
