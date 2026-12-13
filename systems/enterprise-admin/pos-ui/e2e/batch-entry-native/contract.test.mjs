import test from 'node:test';import assert from 'node:assert/strict';
import {assertEvidence,digest,cases,assertReport} from './contract.mjs';import {goodEvidence} from './test-support.mjs';
const check=e=>assertEvidence(e.database,e.browsers,e.api);
test('complete read-only receipt with both fault kinds is accepted',()=>assert.equal(check(goodEvidence()).financialWrites,0));
// Re-hash both sides: each mutation must fail on the policy or data, not a stale digest.
function rewriteRows(e, key, endpoint, page, change) {
  const request = e.api.requests.find(r => r.actor === key && r.path.endsWith(endpoint) && r.page === page);
  request.body = structuredClone(request.body);
  const data = request.body.data;
  change(Array.isArray(data) ? data : data.data);
  request.sha256 = digest(request.body);
  e.browsers.flatMap(b => b.requests).find(r => r.id === request.id).sha256 = request.sha256;
}
for (const [endpoint, page] of [['/product-batches', null], ['/inventory/products', 1], ['/inventory/products', 2]]) {
  for (const [label, actor, mutate, error] of [
    ['reader cost disclosure', 'readerA', rows => { rows[0].costPrice = 10; }, /reader cost must be absent/],
    ['reader null cost', 'readerA', rows => { rows[0].costPrice = null; }, /reader cost must be absent/],
    ['receiver missing cost', 'receiverA', rows => { delete rows[0].costPrice; }, /receiver cost is required/],
    ['receiver wrong cost', 'receiverA', rows => { rows[0].costPrice = 999; }, /receiver cost mismatch/],
    ['missing reader row', 'readerA', rows => rows.pop(), assert.AssertionError],
    ['duplicate reader row', 'readerA', rows => rows.push(rows[0]), assert.AssertionError],
  ]) test('projection rejects ' + label + ' on ' + endpoint + ':' + page, () => {
    const e = goodEvidence();
    rewriteRows(e, actor, endpoint, page, mutate);
    assert.throws(() => check(e), error);
  });
}
test('reader batch cannot expose a joined product cost', () => {
  const e = goodEvidence();
  rewriteRows(e, 'readerA', '/product-batches', null, rows => { rows[0].product = { costPrice: 10 }; });
  assert.throws(() => check(e), /reader joined cost must be absent/);
});
test('both raw batch snapshots still carry the correct cost', () => {
  const e = goodEvidence();
  for (const snap of [e.database.before, e.database.after]) snap.product_batches[0].cost_price++;
  assert.throws(() => check(e), /stored batch cost mismatch/);
});
const mutations={
 'missing balances in both snapshots':e=>{e.database.before.stock_balances=[];e.database.after.stock_balances=[];},
 'wrong balance store in both snapshots':e=>{for(const snapshot of [e.database.before,e.database.after])snapshot.stock_balances[0].store_id=e.f.ids.tenantB;},
 'wrong balance lot in both snapshots':e=>{for(const snapshot of [e.database.before,e.database.after])snapshot.stock_balances[0].batch_id=snapshot.stock_balances[1].batch_id;},
 'wrong balance quantity in both snapshots':e=>{for(const snapshot of [e.database.before,e.database.after])snapshot.stock_balances[0].quantity++;},
 'raw mutation':e=>e.database.after.products[0].stock_quantity++,
 'foreign product':e=>{const r=e.api.requests.find(r=>r.path.endsWith('/inventory/products')&&r.status===200);r.body.data.data[0].tenantId=e.f.ids.tenantB;r.body.data.data[0].id=e.f.product[61].id;r.sha256=digest(r.body);e.browsers.flatMap(b=>b.requests).find(b=>b.id===r.id).sha256=r.sha256;},
 'forged status':e=>e.browsers[0].requests[0].status=500,
 'wrong actor':e=>e.api.requests[0].userId=e.f.ids.deniedA,
 'absent auth read':e=>{const r=e.browsers[0].requests.shift();e.api.requests=e.api.requests.filter(a=>a.id!==r.id);},
 'wrong page total':e=>{const r=e.api.requests.find(r=>r.page===2);r.body.data.total=1;r.sha256=digest(r.body);e.browsers.flatMap(b=>b.requests).find(b=>b.id===r.id).sha256=r.sha256;},
 'forged synthetic hash':e=>e.browsers[0].requests.find(r=>r.fault).deliveredSha256='a'.repeat(64),
 'forged synthetic status':e=>e.browsers[0].requests.find(r=>r.fault).deliveredStatus=200,
 'page one injection':e=>e.browsers[0].requests.find(r=>r.fault).page=1,
 'cancelled only fault':e=>{const r=e.browsers[0].requests.find(r=>r.fault);r.delivered=false;r.cancelled=true;},
 'financial POST':e=>e.browsers[0].requests[0].method='POST',
 'unknown rows':e=>e.database.before.audit_logs.push({id:'unexpected'}),
 'hidden cleanup error':e=>e.database.error={name:'Error'},
 'not drained':e=>e.database.httpDrainedBeforeSnapshot=false,
 'wrong permissions':e=>e.database.expected.actors[0].grants.push('release:products'),
 'UI inventory read instead of separate denied check':e=>{delete e.browsers.find(b=>b.caseId==='batch-denied').requests.find(r=>r.page===1).deniedApiCheck;},
 'late cancelled UI read':e=>{const b=e.browsers.find(b=>b.caseId==='batch-denied');b.requests.push({...b.requests.find(r=>r.page===2),id:'later',dispatched:false,cancelled:true,delivered:false,deniedApiCheck:false});},
 'denied check before UI proof':e=>{e.browsers.find(b=>b.caseId==='batch-denied').requests.find(r=>r.page===1).stage='initial';},
 'missing second denied page on both ledgers':e=>{const b=e.browsers.find(b=>b.caseId==='batch-denied');const r=b.requests.pop();e.api.requests=e.api.requests.filter(a=>a.id!==r.id);},
 'cancelled denied response':e=>{const r=e.browsers.find(b=>b.caseId==='batch-denied').requests.find(r=>r.page===2);r.cancelled=true;r.delivered=false;},
 'reader got create':e=>e.browsers.find(b=>b.caseId==='batch-reader').journey.createDisabled=false,
 'lost draft':e=>e.browsers[0].journey.malformedDraftPreserved=false,
 'missing stage':e=>e.browsers[0].journey.stages=[],
 'missing geometry lifetime':e=>e.browsers[0].contextClosed=false,
 'duplicate request':e=>e.api.requests.push(e.api.requests[0]),
};
for(const[name,mutate]of Object.entries(mutations))test('oracle rejects '+name,()=>{const e=goodEvidence();mutate(e);assert.throws(()=>check(e));});
test('report requires exact five cases without retries',()=>{const report={errors:[],suites:[{specs:cases.map(c=>({title:c.title,ok:true,tests:[{expectedStatus:'passed',status:'expected',results:[{status:'passed',errors:[],duration:1}]}]}))}]};assert.equal(assertReport(report).length,5);report.suites[0].specs[0].tests[0].results.push({status:'passed',errors:[]});assert.throws(()=>assertReport(report));});
