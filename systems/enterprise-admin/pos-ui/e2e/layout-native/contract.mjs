import assert from 'node:assert/strict';
import { assertPrimaryStoreScope, assertEnvironment as staffEnvironment, origin, apiOrigin, databaseUrl, rawTables, loginPath, safeResponse, digest, allowedRequest, loginAttempt, readPaths } from '../staff-entry-native/contract.mjs';
import { assertBrandEvidence } from '../dialog-acceptance/brand-assets.mjs';
export { origin, apiOrigin, databaseUrl, rawTables, loginPath, safeResponse, digest, allowedRequest, loginAttempt, readPaths };
export const cases = [[1440,900],[1024,768],[1180,820]].flatMap(([width,height]) => ['pointer','touch-capable'].map(mode => ({id:`layout-${width}-${mode}`,title:`existing POS reachability and payment cancellation at ${width}x${height} ${mode}`,width,height,mode})));
export const expectedCases=cases.map(row=>row.title);
export const stages=['layout-ready','cart-populated','payment-open','payment-cancelled','split-open','split-cancelled','shift-open','shift-cancelled','cart-cleared'];
export const requestLimit=120, requestSpacingMs=550, nativeDeadlineMs=150_000;
export function assertEnvironment(env,version){staffEnvironment({...env,STAFF_ENTRY_QA_DATABASE_URL:env.LAYOUT_QA_DATABASE_URL},version);assert.equal(env.LAYOUT_QA_DATABASE_URL,databaseUrl);}
export function assertReport(report){assert.deepEqual(report.errors,[]);const specs=[];const visit=s=>{specs.push(...(s.specs??[]));(s.suites??[]).forEach(visit);};report.suites.forEach(visit);assert.deepEqual(specs.map(s=>s.title).sort(),[...expectedCases].sort());return specs.map(s=>{assert.equal(s.ok,true);assert.equal(s.tests.length,1);const t=s.tests[0];assert.equal(t.expectedStatus,'passed');assert.equal(t.status,'expected');assert.equal(t.results.length,1);assert.equal(t.results[0].status,'passed');assert.deepEqual(t.results[0].errors,[]);return{title:s.title,duration:t.results[0].duration};});}
export function assertEvidence(db,browsers,api){
 for(const k of ['beforeEmpty','afterEmpty','httpDrainedBeforeSnapshot'])assert.equal(db[k],true);
 assert.equal(db.error,null);assert.equal(db.cancelled,null);assert.equal(db.browser.exitCode,0);assert.equal(db.browser.signal,null);assert.deepEqual(db.before,db.after);assert.deepEqual(Object.keys(db.before).sort(),rawTables);assert.deepEqual(api.rejected,[]);
 const e=db.expected,b=db.before;assert.equal(e.products.length,12);assert.equal(new Set(e.products.map(p=>p.id)).size,12);
 assertPrimaryStoreScope(b);
 const counts={tenants:1,stores:1,store_memberships:2,users:2,roles:1,permissions:1,role_permissions:1,user_roles:1,customers:1,products:12,product_batches:12,stock_balances:12,shifts:1};
 for(const table of rawTables)assert.equal(b[table].length,counts[table]??0,table);
 assert.equal(b.tenants[0].id,e.tenantId);assert.equal(b.tenants[0].slug,'default');
 const active=b.users.find(u=>u.id===e.userId);assert.equal(active.status,'active');assert.equal(active.tenant_id,e.tenantId);assert.equal(active.full_name,e.fullName);
 assert.equal(b.users.find(u=>u.id===e.inactiveId).status,'suspended');for(const user of b.users){assert.equal(user.tenant_id,e.tenantId);assert.equal(user.deleted_at,null);}
 assert.deepEqual(b.user_roles[0],{tenant_id:e.tenantId,user_id:e.userId,role_id:e.roleId});assert.deepEqual(b.role_permissions[0],{role_id:e.roleId,permission_id:e.permissionId});assert.equal(b.roles[0].id,e.roleId);assert.equal(b.roles[0].tenant_id,e.tenantId);assert.equal(b.permissions[0].id,e.permissionId);assert.equal(b.permissions[0].action,'manage');assert.equal(b.permissions[0].resource,'pos');
 for(const p of e.products){const row=b.products.find(x=>x.id===p.id),batch=b.product_batches.find(x=>x.id===p.batchId);assert.equal(row.tenant_id,e.tenantId);assert.equal(row.name,p.name);assert.equal(row.sku,p.sku);assert.equal(Number(row.retail_price),20);assert.equal(Number(row.cost_price),10);assert.equal(row.stock_quantity,5);assert.equal(batch.product_id,p.id);assert.equal(batch.tenant_id,e.tenantId);assert.equal(batch.quantity,5);assert.equal(Number(batch.cost_price),10);assert.equal(batch.status,'RELEASED');}
 assert.equal(b.shifts[0].id,e.shiftId);assert.equal(b.shifts[0].staff_id,e.userId);assert.equal(b.shifts[0].status,'OPEN');assert.equal(b.shifts[0].tenant_id,e.tenantId);assert.ok(b.shifts[0].opening_cash===0||b.shifts[0].opening_cash==='0');assert.equal(b.shifts[0].closing_cash,null);assert.equal(b.shifts[0].closed_at,null);assert.equal(b.shifts[0].notes,null);
 assert.deepEqual(browsers.map(x=>x.test).sort(),[...expectedCases].sort());const sent=[];
 assert.deepEqual(browsers.map(x=>x.caseId).sort(),cases.map(x=>x.id).sort());
 for(const br of browsers){assert.equal(br.test,cases.find(x=>x.id===br.caseId).title);assert.equal(br.contextClosed,true);assert.equal(br.pending,0);assert.deepEqual(br.errors,[]);assert.deepEqual(br.pageErrors,[]);assertBrandEvidence(br.verifiedBrand);assert.equal(br.journey.beforeToken,false);assert.equal(br.journey.afterToken,true);assert.equal(br.journey.scope,'existing-read-only-layout');
  const j=br.journey,c=cases.find(x=>x.id===br.caseId);assert.deepEqual(j.contextOptions,{isMobile:c.mode==='touch-capable',hasTouch:c.mode==='touch-capable',viewport:{width:c.width,height:c.height}});for(const k of ['paymentCancelled','splitCancelled','shiftCancelled'])assert.deepEqual(j[k],j.populated);
  assert.deepEqual(j.populated.products.map(x=>x.name).sort(),e.products.map(x=>x.name).sort());assert.equal(j.populated.products.length,12);for(const p of j.populated.products)assert.equal(p.quantity,1);assert.equal(j.populated.total,240);assert.equal(j.populated.discount,0);assert.deepEqual(j.cleared,{products:[],total:0,discount:0});assert.equal(j.searchFound,e.products[11].id);
  assert.equal(j.inputMode,cases.find(x=>x.id===br.caseId).mode);assert.ok(j.events.some(x=>x.trusted&&x.kind==='click'));if(j.inputMode==='touch-capable')assert.ok(j.events.some(x=>x.trusted&&x.kind==='pointerdown'&&x.pointerType==='touch'));
  sent.push(...br.requests.filter(r=>r.dispatched));
 }
 assert.ok(sent.length<=requestLimit);assert.equal(new Set(sent.map(x=>x.id)).size,sent.length);assert.deepEqual(sent.map(x=>x.id).sort(),api.requests.map(x=>x.id).sort());
 for(const r of sent){const s=api.requests.find(x=>x.id===r.id);for(const k of ['caseId','method','path','status','sha256','attempt'])assert.equal(r[k],s[k]);assert.equal(r.cancelled,false);assert.equal(r.delivered,true);assert.equal(s.sha256,digest(s.body));assert.ok(allowedRequest(r.method,r.path));assert.equal(s.status,200);assert.equal(s.verifiedSubject,e.userId);assert.equal(s.issuedByRealLogin,true);}
 for(const c of cases){const rows=api.requests.filter(r=>r.caseId===c.id),writes=rows.filter(r=>r.method!=='GET');assert.equal(writes.length,1);assert.equal(writes[0].path,loginPath);assert.equal(writes[0].attempt,'active');assert.equal(writes[0].body.data.user.id,e.userId);assert.equal(writes[0].body.data.user.fullName,e.fullName);assert.equal(writes[0].body.data.accessTokenPresent,true);for(const p of readPaths)assert.ok(rows.some(r=>r.method==='GET'&&r.path===p));
  for(const row of rows.filter(r=>r.path.endsWith('/checkout-context')))assert.deepEqual(row.body,{success:true,data:{tenantId:e.tenantId,userId:e.userId}});
  for(const row of rows.filter(r=>r.path.endsWith('/staff'))){assert.equal(row.body.success,true);assert.equal(row.body.data.length,1);assert.equal(row.body.data[0].id,e.userId);assert.equal(row.body.data[0].fullName,e.fullName);}
  // Scope and exact cash/state are verified independently against the database,
  // membership, real login and checkout context above. The public read is minimal.
  for(const row of rows.filter(r=>r.path.endsWith('/shift/active'))){
   const raw=b.shifts[0];
   assert.match(raw.opened_at,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/);
   assert.deepEqual(row.body,{success:true,data:{id:raw.id,status:raw.status,openedAt:new Date(raw.opened_at+'Z').toISOString(),staff:{id:raw.staff_id,fullName:e.fullName}}});
  }
  const products=rows.filter(r=>r.path.endsWith('/products'));for(const row of products){assert.equal(row.body.success,true);assert.ok([1,12].includes(row.body.data.length));assert.equal(new Set(row.body.data.map(p=>p.id)).size,row.body.data.length);for(const p of row.body.data){const expected=e.products.find(x=>x.id===p.id);assert.ok(expected);assert.equal(p.name,expected.name);assert.equal(p.sku,expected.sku);assert.equal(Number(p.retailPrice),20);assert.equal(p.stockQuantity,5);}}
  assert.ok(products.some(r=>r.body.data.length===12));assert.ok(products.some(r=>r.body.data.length===1&&r.body.data[0].id===e.products[11].id));
 }
 return{requests:sent.length,loginPosts:cases.length,financialWrites:0,rawTablesUnchanged: Object.keys(b).length,productsPerCart:12,totalPerCart:240,contexts:cases.length};
}
