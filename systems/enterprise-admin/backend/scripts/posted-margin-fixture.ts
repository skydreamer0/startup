import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PrismaClient, Prisma } from '@prisma/client';
import request from 'supertest';
import app from '../src/app';
import { taipeiBusinessDay } from '../src/lib/business-day';
import { hashPassword } from '../src/lib/password';
import { basePrisma } from '../src/lib/prisma';
import { withScopedTransaction } from '../src/platform/access/scoped-db';
import { assertRuntimeRole } from '../src/platform/access/runtime-role';
import { postedMarginQuery, postedMarginSql, type readPostedMargin } from '../src/modules/reports/posted-margin.service';
import { compareWorkbook, receiveAtMidnight, sourceDigest } from './posted-margin-checks';

// Synthetic historical data supplied explicitly at original timestamps. This
// does not backdate the app clock, edit posted facts or insert a valuation.
async function history(owner: PrismaClient, tenantId: string, actorId: string, shiftId: string, stockLocationId: string) {
  const store = { tenantId, storeId: tenantId };
  const customer = await owner.customer.findFirstOrThrow({where:{tenantId}});
  await owner.$transaction(async tx => {
    await tx.$queryRaw`SELECT set_config('pharmacy.ledger_writer','2',true)`;
    for (const [sku,qty,cost,sold] of [['TURN',10,4,2],['IDLE',5,10,0],['MISSING',2,5,1]] as const) {
      const missing = sku==='MISSING';
      const start = new Date(missing?'2024-03-31T16:00:00.000Z':'2024-01-31T15:59:59.999Z');
      const end = new Date(missing?'2024-03-31T16:00:00.000Z':'2024-02-29T15:59:59.999Z');
      const {id:productId} = await tx.product.create({data:{tenantId,sku,name:sku,retailPrice:10,costPrice:888,
        createdAt:start,stockQuantity:qty-sold}});
      const batch = await tx.productBatch.create({data:{...store,productId,batchNumber:sku,costPrice:cost,
        status:'RELEASED',expiryDate:new Date('2099-01-01'),quantity:qty-sold}});
      const position = {...store,productId,batchId:batch.id,stockLocationId};
      const inbound = await tx.inventoryTransaction.create({data:{...position,type:'IN',sourceType:'RECEIPT_DELIVERY',
        sourceId:randomUUID(),reason:'Synthetic opening receipt',costPriceAtReceipt:cost,quantity:qty,createdAt:start}});
      await tx.stockEntry.create({data:{...position,movementId:inbound.id,createdAt:start,disposition:'RELEASED',delta:qty}});
      if (!missing) await tx.receiptCostLayer.create({data:{...position,movementId:inbound.id,unitCost:cost,quantity:qty,createdAt:start}});
      await tx.stockBalance.create({data:{...position,disposition:'RELEASED',quantity:qty-sold}});
      if (!sold) continue;
      const version = 'TEST_ONLY_V1', amount = sold*10;
      const sale = await tx.order.create({data:{...store,customerId:customer.id,shiftId,status:'completed',
        financePolicyVersion:version,businessDate:new Date(missing?'2024-04-01':'2024-02-29'),createdAt:end,totalAmount:amount,
        paymentStatus:missing?'paid':'partially_refunded',payments:{create:{...store,method:'CASH',amount}},
        items:{create:{...store,productId,netAmount:amount,unitPrice:10,finalUnitPrice:10,discountRateExact:0,quantity:sold}}},
        include:{items:true,payments:true}});
      const line = sale.items[0];
      const stockAt = missing ? new Date('2024-03-31T15:59:59.999Z') : end;
      const out = await tx.inventoryTransaction.create({data:{...store,productId,type:'OUT',quantity:sold,
        sourceType:'SALE',sourceId:line.id,referenceId:sale.id,reason:'Synthetic sale',createdAt:stockAt}});
      await tx.stockEntry.create({data:{...position,movementId:out.id,disposition:'RELEASED',delta:-sold,createdAt:stockAt}});
      await tx.saleBatchAllocation.create({data:{...store,productId,batchId:batch.id,orderId:sale.id,orderItemId:line.id,
        movementId:out.id,quantity:sold,expiryDateAtSale:batch.expiryDate,createdAt:end}});
      if (missing) continue;
      await tx.refundFact.create({data:{...store,orderId:sale.id,orderItemId:line.id,paymentId:sale.payments[0].id,
        method:'CASH',currency:'TWD',quantity:1,amount:10,actorId,shiftId,commandId:randomUUID(),policyVersion:version,
        reason:'Synthetic next-month refund',businessDate:new Date('2024-03-01'),occurredAt:new Date(+end+1)}});
    }
  });
}

async function fixture() {
  const ownerUrl = new URL(process.env.POSTED_OWNER_URL!), runtime = new URL(process.env.DATABASE_URL!);
  for (const url of [ownerUrl, runtime]) {
    assert.equal(url.hostname, 'localhost');
    assert.equal(url.pathname, '/posted_margin_synthetic');
    assert.match(url.searchParams.get('host') ?? '', /\/phrc-[A-Za-z0-9]+\/profit$/);
  }
  assert.equal(ownerUrl.search, runtime.search);
  assert.equal(ownerUrl.username, 'fixture_owner');
  assert.equal(runtime.username, 'profit_runtime');
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(process.env.PHARMACY_FINANCE_PROFILE, 'TEST_ONLY_V1');
  const owner = new PrismaClient({ datasourceUrl: ownerUrl.href });
  try {
    await assertRuntimeRole(basePrisma);
    for (const client of [basePrisma, owner]) {
      assert.deepEqual(await client.$queryRaw`SELECT inet_client_addr() IS NULL AS local`, [{ local: true }]);
    }
    const { id: tenantId } = await owner.tenant.create({ data: { slug: 'default', name: '合成財務核對', plan: 'pro' } });
    const role = await owner.role.create({ data: { tenantId, name: 'Synthetic reports operator' } });
    const grants = new Map<string, string>();
    for (const permission of ['read:reports','read:products','read:orders','create:orders','create:products','update:products',
      'release:product_batches','manage:pos','read:shifts','manage:shifts','register:refund']) {
      const [action,resource] = permission.split(':');
      const p = await owner.permission.upsert({ where: { action_resource: { action,resource } }, create: { action,resource }, update: {} });
      await owner.rolePermission.create({ data: { roleId: role.id, permissionId: p.id } });
      grants.set(permission, p.id);
    }
    const password = randomUUID(), email = 'finance@fixture.invalid';
    const actor = await owner.user.create({ data: { tenantId, fullName: '合成報表測試', email, passwordHash: await hashPassword(password),
      userRoles: { create: { roleId: role.id } } } });
    const scope = { tenantId, storeId: tenantId, actorId: actor.id };
    await owner.customer.create({ data: { tenantId, phone: 'WALK_IN' } });
    const shift = await owner.shift.create({ data: { tenantId, staffId: actor.id } });
    const bin = await owner.stockLocation.create({ data: { tenantId, storeId: tenantId, name: '架一', code: 'A' } });
    const product = await owner.product.create({ data: { tenantId, sku: 'COST-01', name: '合成歷史成本商品',
      retailPrice: '20.0001', costPrice: '98', stockUnitLabel: '盒' } });
    const other = await owner.tenant.create({ data: { slug: 'unrelated-store', name: 'Other tenant', plan: 'pro' } });
    await owner.product.create({ data: { tenantId: other.id, sku: product.sku, name: 'FOREIGN_PRODUCT', retailPrice: 900, costPrice: 800 } });
    const prefix = '/api/v1/admin';
    const token = (await request(app).post(prefix + '/auth/login').send({email, password}).expect(200)).body.data.accessToken;
    const get = async (path: string, expected = 200) => {
      const response = await request(app).get(prefix + path).set('Authorization','Bearer ' + token);
      assert.equal(response.status, expected, path + ' ' + JSON.stringify(response.body));
      if (expected === 200 && path.startsWith('/reports/posted-margin')) {
        assert.equal(response.headers['cache-control'], 'private, no-store');
      }
      return response.body.data;
    };
    const post = async (path: string, body: object, expected = 200) => {
      const response = await request(app).post(prefix + path).set('Authorization','Bearer ' + token).send(body);
      assert.equal(response.status, expected, path + ' ' + JSON.stringify(response.body));
      return response.body.data;
    };
    const ops = (path: string, body: object) => post('/inventory/operations/' + path, { commandId: randomUUID(), ...body });
    const receive = async (productId: string, batchNumber: string, unitCost: string, quantity: number, locationId = bin.id) => {
      const line = await ops('purchase-lines', { productId, stockLocationId: locationId, orderedQuantity: quantity });
      const approval = await ops('receipt-approvals', { purchaseLineId: line.id, lineRevision: 1, batchNumber,
        expiryDate: '2099-01-01T00:00:00.000Z', unitCost, delivered: quantity, released: quantity,
        pending: 0, rejected: 0, quarantined: 0, sourceRevision: 'Synthetic signed receipt' });
      await ops('deliveries', {approvalId: approval.id});
    };
    const day = taipeiBusinessDay().date, period = day.slice(0,7);
    const route = '/reports/posted-margin?period=' + period;
    const report = (suffix = '') => get(route + suffix);
    const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const exportRequest = (path: string, fingerprint?: string, bearer = token) => {
      const operation = request(app).get(prefix + path).set('Authorization','Bearer ' + bearer).set('Accept',mime);
      return fingerprint ? operation.set('X-Posted-Page',fingerprint) : operation;
    };
    const download = async (path:string, source:Awaited<ReturnType<typeof readPostedMargin>>, bearer = token) => {
      const xlsx = await exportRequest(path,source.pageFingerprint,bearer).buffer(true)
        .parse((res,callback) => {
          const chunks:Buffer[] = [];
          res.on('data',bytes => chunks.push(Buffer.from(bytes)));
          res.on('end',() => callback(null,Buffer.concat(chunks)));
        }).expect(200);
      assert.equal(xlsx.headers['content-type'],mime);
      assert.equal(xlsx.headers['x-posted-page'],source.pageFingerprint);
      assert.equal(xlsx.headers['cache-control'],'private, no-store');
      assert.equal(xlsx.headers['content-disposition'],
        `attachment; filename="posted-margin-${source.period}-${source.sort}-p${source.page}.xlsx"`);
      await compareWorkbook(xlsx.body,source);
    };
    const dayPath = '/daily-settlements/v2/store-days/' + day;
    for (const suffix of ['&tenantId=x','&storeId=x','&limit=101','&page=0','&sort=price','&period=2026-01']) {
      await get(route + suffix, 400);
    }
    await get('/reports/posted-margin?period=2026-13',400);
    await get('/reports/posted-margin?period=9998-12',400);
    const empty = await report();
    assert.equal(empty.total, 0);
    assert.equal(empty.summary.capital, null);
    assert.deepEqual(empty.store,{code:'PRIMARY',name:'合成財務核對'});
    assert.deepEqual(empty.days,[]);
    await exportRequest(route,empty.pageFingerprint).expect(409);
    await exportRequest(route).expect(400);
    await exportRequest(route,'bad').expect(400);
    await request(app).get(prefix+route).set('Authorization','Bearer '+token)
      .set('X-Posted-Page',empty.pageFingerprint).expect(400);
    await receive(product.id, 'COST-LOT', '10.0001', 10);
    const checkout = { commandId: randomUUID(), shiftId: shift.id, paymentMethod: 'CASH',
      cartItems: [{ productId: product.id, quantity: 3 }], orderDiscountAmount: 3 };
    const sale = await post('/pos/checkout', checkout, 201);
    assert.deepEqual(await post('/pos/checkout', checkout, 201), sale);
    const allocation = await owner.saleBatchAllocation.findFirstOrThrow({where: {orderId: sale.id}});
    const [cost] = await owner.$queryRaw<{evidence: object}[]>`SELECT cost_evidence AS evidence FROM sale_batch_allocations WHERE id=${allocation.id}`;
    assert.deepEqual(cost.evidence, {version: 1, amount: '30.0003', unitCost: '10.0001',
      bins: [{locationId: bin.id, quantity: 3, unitCost: '10.0001',
        sourceMovements: [(await owner.receiptCostLayer.findFirstOrThrow({where: {productId: product.id}})).movementId]}]});
    assert(!JSON.stringify(await get('/pos/orders/' + sale.id)).includes('costEvidence'));
    await assert.rejects(owner.$executeRaw`UPDATE sale_batch_allocations SET cost_evidence=NULL WHERE id=${allocation.id}`, /posted facts are immutable/);
    await assert.rejects(owner.$executeRaw`DELETE FROM sale_batch_allocations WHERE id=${allocation.id}`, /posted facts are immutable/);
    const original = await report();
    assert.equal(original.total, 1);
    const item = original.items[0];
    assert.deepEqual([item.sales, item.saleCost, item.margin, item.capital], ['57.0003', '30.0003', '27', '70.0007']);
    assert.deepEqual([original.summary.paid, original.summary.netCash, original.summary.reconciled], ['57.0003','57.0003',true]);
    for (const paymentStatus of ['refunded','partially_refunded']) {
      await owner.order.update({where:{id:sale.id},data:{paymentStatus}});
      const orphaned = await report();
      assert.deepEqual([orphaned.summary.paid,orphaned.summary.unresolvedOrders,orphaned.summary.margin,
        orphaned.items[0].sales,orphaned.items[0].margin],['57.0003',1,null,null,null]);
    }
    await owner.order.update({where:{id:sale.id},data:{paymentStatus:'paid'}});
    assert.deepEqual((await report()).items,original.items);
    await owner.product.update({where:{id:product.id},data:{costPrice: '99.9999', retailPrice: '300.0002'}});
    await owner.productBatch.update({where:{id:allocation.batchId},data:{costPrice:'999.99'}});
    assert.deepEqual((await report()).items, original.items);
    await receive(product.id, 'COST-LOT', '12.0001', 5);
    const after = await report();
    assert.equal(after.items[0].margin, '27');
    assert.equal(after.items[0].capital, '130.0012');
    const options = await get('/pos/orders/' + sale.id + '/refund-options');
    const refund = { payloadVersion:2, expectedRevision:0, policyVersion:'TEST_ONLY_V1', commandId: randomUUID(),
      orderId:sale.id, orderItemId:options.lines[0].orderItemId, paymentId:options.payments[0].paymentId,
      amount:'19.0001', quantity:'1', reason:'Synthetic monetary refund' };
    const paid = await post('/pos/refund-commands',refund,201);
    assert.deepEqual(await post('/pos/refund-commands',refund,201),paid);
    const cashOnly = await report();
    assert.deepEqual([cashOnly.summary.revenue,cashOnly.summary.cogs,cashOnly.summary.margin,
      cashOnly.summary.returnCost,cashOnly.summary.capital],['38.0002','30.0003','7.9999','0','130.0012']);
    await owner.order.update({where:{id:sale.id},data:{paymentStatus:'paid'}});
    const staleStatus = await report();
    assert.deepEqual([staleStatus.summary.paidBack,staleStatus.summary.unresolvedOrders,
      staleStatus.items[0].revenue,staleStatus.items[0].margin],['19.0001',1,null,null]);
    await owner.order.update({where:{id:sale.id},data:{paymentStatus:'partially_refunded'}});
    assert.deepEqual((await report()).items,cashOnly.items);
    const back = {commandId:randomUUID(),allocationId:allocation.id,stockLocationId:bin.id,observedBatchId:allocation.batchId,
      quantity:1,reason:'Synthetic physical return'};
    const returned = await ops('returns',back);
    assert.deepEqual(await ops('returns',back),returned);
    const observed = await report();
    assert.deepEqual([observed.summary.netCash,observed.summary.returnCost,observed.summary.cogs,
      observed.summary.margin,observed.summary.capital],['38.0002','10.0001','20.0002','18','140.0013']);
    const ledger = await get(dayPath);
    assert.deepEqual([ledger.paid, ledger.refunded, ledger.netCash], [observed.summary.paid, observed.summary.paidBack, observed.summary.netCash]);
    await post(dayPath+'/close',{fingerprint:ledger.fingerprint});
    const closed = await report();
    assert.deepEqual([closed.summary.matchedDays,closed.summary.changedDays,closed.summary.reconciled],[1,0,true]);
    assert.deepEqual(closed.days,[{businessDate:day,paid:ledger.paid,paidBack:ledger.refunded,netCash:ledger.netCash,
      unresolvedOrders:0,closeStatus:'MATCHED'}]);
    assert.match(closed.pageFingerprint,/^[0-9a-f]{64}$/);
    await exportRequest(route,observed.pageFingerprint).expect(409);
    await exportRequest(route+'&sort=revenue',closed.pageFingerprint).expect(409);
    await exportRequest(route,closed.pageFingerprint).set('x-store-id',randomUUID()).expect(403);
    await exportRequest(route,closed.pageFingerprint).set('x-tenant-id',other.id).expect(401);
    const sameStoreReader = await owner.user.create({ data: { tenantId, fullName:'第二位讀者',
      email:'second@fixture.invalid',passwordHash:actor.passwordHash,userRoles:{create:{roleId:role.id}} } });
    const secondToken = (await request(app).post(prefix+'/auth/login').send({email:sameStoreReader.email,password}).expect(200)).body.data.accessToken;
    const ownPage = (await request(app).get(prefix+route).set('Authorization','Bearer '+secondToken).expect(200)).body.data;
    assert.notEqual(ownPage.pageFingerprint,closed.pageFingerprint);
    assert.deepEqual(ownPage.items,closed.items);
    await exportRequest(route,closed.pageFingerprint,secondToken).expect(409);
    await download(route,ownPage,secondToken);
    const factsBefore = await sourceDigest(scope);
    const replay = await report();
    assert.equal(replay.pageFingerprint,closed.pageFingerprint);
    assert.deepEqual(replay.days,closed.days);
    await download(route,replay);
    const factsAfter = await sourceDigest(scope);
    assert.deepEqual(factsAfter,factsBefore);
    console.log('POSTED_READ_ONLY', JSON.stringify({before:factsBefore,after:factsAfter}));
    console.log('POSTED_FLOW', JSON.stringify(closed.summary));
    const [plan] = await withScopedTransaction(scope,tx => tx.$queryRaw<{'QUERY PLAN': {'Execution Time':number}[]}[]>(
      Prisma.sql`EXPLAIN (ANALYZE,FORMAT JSON) ${postedMarginSql(scope,postedMarginQuery.parse({period}))}`));
    console.log('POSTED_EXPLAIN_MS',plan['QUERY PLAN'][0]['Execution Time']);
    // A drift in the quantity projection cannot rewrite immutable sales.
    const balance = await owner.stockBalance.findFirstOrThrow({where:{productId:product.id,disposition:'RELEASED'}});
    await owner.stockBalance.update({where:{id:balance.id},data:{quantity:{increment:1}}});
    const drift = await report();
    assert.deepEqual([drift.summary.stockMismatches,drift.items[0].stockMismatch,drift.summary.capital,
      drift.items[0].capital,drift.summary.margin],[1,true,null,null,'18']);
    await owner.stockBalance.update({where:{id:balance.id},data:{quantity:{decrement:1}}});
    assert.deepEqual((await report()).summary,closed.summary);
    // A reported day cannot be attributed to an unrelated tenant or a stale permission.
    for (const grant of ['read:reports','read:products','read:shifts']) {
      const permissionId = grants.get(grant)!;
      await owner.rolePermission.deleteMany({where:{roleId:role.id,permissionId}});
      await get(route,403);
      await exportRequest(route,closed.pageFingerprint).expect(403);
      await owner.rolePermission.create({data:{roleId:role.id,permissionId}});
    }
    assert.deepEqual((await report()).items,closed.items);
    await owner.orderPayment.update({where:{id:options.payments[0].paymentId},data:{amount:'55'}});
    const changed = await report();
    assert.deepEqual([changed.summary.reconciled,changed.summary.changedDays,changed.summary.margin,
      changed.items[0].revenue],[false,1,null,null]);
    assert.deepEqual(changed.days,[{businessDate:day,paid:'55',paidBack:'19.0001',netCash:null,
      unresolvedOrders:1,closeStatus:'CHANGED'}]);
    await exportRequest(route,closed.pageFingerprint).expect(409);
    await download(route,changed);
    await owner.orderPayment.update({where:{id:options.payments[0].paymentId},data:{amount:'57.0003'}});
    assert.equal((await report()).summary.matchedDays,1);
    // An ordinary /orders issue reduces stock without a payment. A matched
    // drawer can coexist with one pending order spanning several products.
    const customer = await owner.customer.findFirstOrThrow({where:{tenantId}});
    const lines = [];
    for (const sku of ['PENDING-A','PENDING-B']) {
      const pendingProduct = await owner.product.create({data:{tenantId,sku,name:sku,retailPrice:25,costPrice:99}});
      await receive(pendingProduct.id,sku,'10.0001',3);
      lines.push({productId:pendingProduct.id,quantity:1});
    }
    const noDebit = await owner.order.create({data:{tenantId,customerId:customer.id,status:'pending',totalAmount:25,
      items:{create:{...lines[0],unitPrice:25}}}});
    assert.equal((await report()).summary.pendingUnpaidOrders,0);
    const pending = await post('/orders',{customerId:customer.id,items:lines},201);
    assert.deepEqual([pending.status,pending.paymentStatus,await owner.orderPayment.count({where:{orderId:pending.id}})],
      ['pending','unpaid',0]);
    const pendingReport = await report();
    const p = pendingReport.summary;
    assert.deepEqual([p.pendingUnpaidOrders,p.matchedDays,p.changedDays,p.unresolvedOrders,p.unclosedDays,p.reconciled,
      p.sales,p.revenue,p.margin,p.paid,p.paidBack,p.netCash,p.missingProducts],
      [1,1,0,0,0,false,null,null,null,'57.0003','19.0001','38.0002',2]);
    for (const {productId} of lines) {
      const row = pendingReport.items.find((x:{id:string})=>x.id===productId);
      assert.deepEqual([row.saleCost,row.capital,row.sales,row.margin],['10.0001','20.0002',null,null]);
    }
    assert.equal(pendingReport.items.find((x:{id:string})=>x.id===product.id).margin,'18');
    assert.deepEqual((await report('&limit=1&page=2')).summary,p);
    const raw = JSON.stringify(pendingReport);
    for (const id of [pending.id,customer.id,noDebit.id]) assert(!raw.includes(id));
    for (const otherScope of [{...scope,tenantId:other.id,storeId:other.id},{...scope,storeId:randomUUID()}]) {
      const [outside] = await owner.$queryRaw<{summary:{pendingUnpaidOrders:number}}[]>(
        postedMarginSql(otherScope,postedMarginQuery.parse({period})));
      assert.equal(outside.summary.pendingUnpaidOrders,0);
    }
    for (const [status,paymentStatus] of [['cancelled','unpaid'],['pending','paid'],['completed','unpaid']]) {
      await owner.order.update({where:{id:pending.id},data:{status,paymentStatus}});
      assert.equal((await report()).summary.pendingUnpaidOrders,0);
    }
    await owner.order.update({where:{id:pending.id},data:{status:'pending',paymentStatus:'unpaid'}});
    assert.deepEqual((await report()).summary,p);
    console.log('POSTED_PENDING',JSON.stringify(p));
    // A new sale from a mixed-price bin must not retroactively select a FIFO layer.
    const mixedSale = await post('/pos/checkout',{...checkout,commandId:randomUUID(),orderDiscountAmount:0,
      cartItems:[{productId:product.id,quantity:1}]},201);
    const [unknown] = await owner.$queryRaw<{evidence: object}[]>`
      SELECT cost_evidence AS evidence FROM sale_batch_allocations WHERE order_id=${mixedSale.id}`;
    assert.deepEqual(unknown.evidence,{version:1,reason:'COST_UNPROVEN'});
    await assert.rejects(owner.$executeRaw`DELETE FROM sale_batch_allocations WHERE order_id=${mixedSale.id}`,
      /posted facts are immutable/);
    console.log('POSTED_V2_PASS', 'both priced and unproven sales retain immutable evidence');
    const mixed = await report();
    const mixedItem = mixed.items.find((x:{id:string})=>x.id===product.id);
    assert.deepEqual([mixedItem.saleCost,mixedItem.margin,mixedItem.capital,mixed.summary.missingProducts],
      [null,null,null,3]);
    // An actual tender is evidence even if an imported status is stale.
    await owner.order.update({where:{id:mixedSale.id},data:{status:'pending',paymentStatus:'unpaid'}});
    assert.equal((await report()).summary.pendingUnpaidOrders,1);
    await owner.order.update({where:{id:mixedSale.id},data:{status:'completed',paymentStatus:'paid'}});
    const [still] = await owner.$queryRaw<{evidence: object}[]>`SELECT cost_evidence AS evidence FROM sale_batch_allocations WHERE id=${allocation.id}`;
    assert.deepEqual(still.evidence,cost.evidence);
    const bin2 = await owner.stockLocation.create({data:{tenantId,storeId:tenantId,code:'B',name:'架二'}});
    const second = await owner.product.create({data:{tenantId,sku:'BINS',name:'跨庫位商品',retailPrice:50,costPrice:400}});
    await receive(second.id,'SAME', '10',1,bin.id);
    await receive(second.id,'SAME', '12',1,bin2.id);
    const sold = await post('/pos/checkout',{...checkout,commandId:randomUUID(),orderDiscountAmount:0,
      cartItems:[{productId:second.id,quantity:2}]},201);
    const split = await owner.saleBatchAllocation.findFirstOrThrow({where:{orderId:sold.id}});
    const firstPage = await report('&limit=1');
    const secondPage = await report('&limit=1&page=2');
    assert.deepEqual(firstPage.summary,secondPage.summary);
    assert.equal(firstPage.items[0].sku,'BINS');
    assert.deepEqual([firstPage.items[0].saleCost, firstPage.items[0].margin],['22','78']);
    assert.equal(secondPage.items[0].sku,product.sku);
    await exportRequest(route+'&limit=1&page=2',firstPage.pageFingerprint).expect(409);
    await download(route+'&limit=1&page=2',secondPage);
    await ops('returns',{...back,commandId:randomUUID(),allocationId:split.id,observedBatchId:split.batchId});
    const partial = (await report('&sort=revenue')).items.find((i:{sku:string})=>i.sku==='BINS');
    assert.equal(partial.returnCost,null);
    assert.equal(partial.margin,null);
    await ops('returns',{...back,commandId:randomUUID(),allocationId:split.id,observedBatchId:split.batchId,stockLocationId:bin2.id});
    const splitBack = (await report()).items.find((i:{sku:string})=>i.sku==='BINS');
    assert.deepEqual([splitBack.saleCost,splitBack.returnCost,splitBack.capital,splitBack.margin],['22',null,null,null]);
    // A new product has the same price in both bins. A partial physical
    // return has an unambiguous unit cost, even in the other bin.
    const uniform = await owner.product.create({data:{tenantId,sku:'000000000000000000456',name:'=1+2',retailPrice:15,costPrice:990}});
    await receive(uniform.id,'EQUAL','10.0001',1,bin.id);
    await receive(uniform.id,'EQUAL','10.0001',1,bin2.id);
    const both = await post('/pos/checkout',{...checkout,commandId:randomUUID(),orderDiscountAmount:0,
      cartItems:[{productId:uniform.id,quantity:2}]},201);
    const source = await owner.saleBatchAllocation.findFirstOrThrow({where:{orderId:both.id}});
    const samePrice = {...back,commandId:randomUUID(),allocationId:source.id,observedBatchId:source.batchId,stockLocationId:bin2.id};
    const intake = await ops('returns',samePrice);
    assert.deepEqual(await ops('returns',samePrice),intake);
    const equal = (await report()).items.find((i:{sku:string})=>i.sku===uniform.sku);
    assert.deepEqual([equal.saleCost,equal.returnCost,equal.cogs,equal.capital,equal.margin],
      ['20.0002','10.0001','10.0001','10.0001','19.9999']);
    console.log('POSTED_BIN_CONTROL',JSON.stringify({different:[splitBack.saleCost,splitBack.returnCost,splitBack.margin],
      equal:[equal.saleCost,equal.returnCost,equal.margin]}));
    // A status-only legacy sale has no historical basis, even if its current cost is known.
    const oldProduct = await owner.product.create({data:{tenantId,sku:'LEGACY',name:'舊資料',retailPrice:10,costPrice:2}});
    await owner.order.create({data:{tenantId,customerId:customer.id,totalAmount:10,status:'refunded',paymentStatus:'paid',
      businessDate:new Date(day),items:{create:{productId:oldProduct.id,quantity:1,unitPrice:10}}}});
    const legacy = (await report()).items.find((i:{sku:string})=>i.sku==='LEGACY');
    assert.deepEqual([legacy.quantity,legacy.revenue,legacy.saleCost,legacy.margin],[null,null,null,null]);
    // A v1 status-only refund may have the default unpaid marker and no tender.
    // Report it on the original day, never as cash or an inferred refund payment.
    const legacyDate = '2023-11-02';
    const legacyPath = '/daily-settlements/v2/store-days/' + legacyDate;
    const imported = { tenantId, storeId: tenantId, customerId: customer.id, totalAmount: 9 };
    const statusOnly = await owner.order.create({data:{ ...imported, status:'refunded',
      createdAt:new Date('2023-11-01T16:00:00.000Z') }});
    const dated = await owner.order.create({data:{ ...imported, status:'refunded',
      businessDate:new Date(legacyDate), createdAt:new Date('2023-11-01T15:59:59.999Z') }});
    await owner.order.create({data:{ ...imported, status:'pending', businessDate:new Date(legacyDate) }});
    assert.deepEqual([statusOnly.paymentStatus, statusOnly.businessDate, dated.paymentStatus], ['unpaid',null,'unpaid']);
    const unresolved = await get(legacyPath);
    assert.deepEqual([unresolved.paid,unresolved.refunded,unresolved.netCash,unresolved.unresolved,unresolved.total,
      unresolved.closedId], ['0','0',null,2,2,null]);
    assert.deepEqual(unresolved.events.map((event:{orderId:string})=>event.orderId).sort(),[dated.id,statusOnly.id].sort());
    for (const event of unresolved.events) {
      assert.deepEqual([event.kind,event.method,event.amount],['UNRECONCILED_ORDER',null,null]);
    }
    await post(legacyPath+'/close',{fingerprint:unresolved.fingerprint},409);
    assert.deepEqual(await get(legacyPath),unresolved);
    const historical = await get('/reports/posted-margin?period=2023-11');
    assert.deepEqual(historical.days,[{businessDate:legacyDate,paid:'0',paidBack:'0',netCash:null,
      unresolvedOrders:2,closeStatus:'UNCLOSED'}]);
    assert.deepEqual([historical.summary.margin,historical.summary.netCash,historical.summary.reconciled],[null,null,false]);
    console.log('POSTED_STATUS_ONLY_REFUND',JSON.stringify(historical.days));
    // Imported tender with no matching item rows must remain visible. Nothing
    // in the empty product list can prove a zero cost for that sale.
    const paidWithoutLines = (date: string) => owner.order.create({data:{tenantId,storeId:tenantId,
      customerId:customer.id,shiftId:shift.id,totalAmount:'13.0001',status:'completed',paymentStatus:'paid',
      businessDate:new Date(date),createdAt:new Date(date+'T15:59:59.999Z'),
      payments:{create:{tenantId,storeId:tenantId,method:'CASH',amount:'13.0001'}}}});
    await paidWithoutLines('2023-12-31');
    const noLines = await get('/reports/posted-margin?period=2023-12');
    assert.deepEqual([noLines.total,noLines.summary.paid,noLines.summary.sales,noLines.summary.saleCost,noLines.summary.cogs,
      noLines.summary.margin,noLines.summary.reconciled],[0,'13.0001',null,null,null,null,false]);
    assert.deepEqual(noLines.days,[{businessDate:'2023-12-31',paid:'13.0001',paidBack:'0',netCash:'13.0001',
      unresolvedOrders:0,closeStatus:'UNCLOSED'}]);
    console.log('POSTED_NO_LINES',JSON.stringify({days:noLines.days,summary:noLines.summary}));
    // The actual UTC end of a Taipei leap month, followed by a refund one millisecond later.
    await history(owner,tenantId,actor.id,shift.id,bin.id);
    const feb = await get('/reports/posted-margin?period=2024-02&sort=inactive');
    assert.equal(feb.complete,true);
    assert.equal(feb.summary.pendingUnpaidOrders,0);
    assert.equal(feb.items[0].sku,'IDLE');
    assert.deepEqual([feb.summary.sales,feb.summary.refunded,feb.summary.margin,feb.summary.openingCapital,
      feb.summary.capital,feb.summary.turnover,feb.summary.inactiveCapital],['20','0','12','90','82','0.093','50']);
    assert.deepEqual([feb.items[1].turnover,feb.items[1].inactiveCapital],['0.2222','0']);
    const mar = await get('/reports/posted-margin?period=2024-03');
    assert.deepEqual([mar.summary.sales,mar.summary.paidBack,mar.summary.netCash,mar.summary.margin,mar.summary.capital],
      ['0','10','-10','-10','82']);
    assert.deepEqual(mar.days,[{businessDate:'2024-03-01',paid:'0',paidBack:'10',netCash:'-10',
      unresolvedOrders:0,closeStatus:'UNCLOSED'}]);
    assert.deepEqual(feb.days,[{businessDate:'2024-02-29',paid:'20',paidBack:'0',netCash:'20',
      unresolvedOrders:0,closeStatus:'UNCLOSED'}]);
    // The stock entry has its own timestamp. No lock-wait, policy or fiscal
    // date is simulated. New master costs cannot change either month.
    await receiveAtMidnight(owner,tenantId,bin.id);
    const beforeReturn = await get('/reports/posted-margin?period=2024-02&sort=inactive');
    const afterReturn = await get('/reports/posted-margin?period=2024-03');
    assert.equal(beforeReturn.pageFingerprint,feb.pageFingerprint);
    assert.deepEqual(beforeReturn.items,feb.items);
    assert.deepEqual(beforeReturn.summary,feb.summary);
    assert.deepEqual(afterReturn.days,mar.days);
    assert.deepEqual([afterReturn.summary.returnCost,afterReturn.summary.cogs,afterReturn.summary.margin,
      afterReturn.summary.netCash,afterReturn.summary.openingCapital,afterReturn.summary.capital,
      afterReturn.summary.turnover,afterReturn.summary.inactiveCapital],['4','-4','-6','-10','82','86','-0.0476','86']);
    assert.equal(afterReturn.items.find((item:{sku:string})=>item.sku==='TURN').capital,'36');
    await exportRequest('/reports/posted-margin?period=2024-03',mar.pageFingerprint).expect(409);
    await download('/reports/posted-margin?period=2024-03',afterReturn);
    console.log('POSTED_MONTH_BOUNDARY',JSON.stringify({feb:feb.summary,refund:mar.summary,
      physical:afterReturn.summary,days:afterReturn.days}));
    assert.equal((await get('/reports/posted-margin?period=2024-02&sort=quantity')).items[0].sku,'TURN');
    assert.equal((await get('/reports/posted-margin?period=2024-02&sort=capital')).items[0].sku,'IDLE');
    const april = await get('/reports/posted-margin?period=2024-04');
    const missing = april.items.find((i:{sku:string})=>i.sku==='MISSING');
    assert.deepEqual([missing.revenue,missing.saleCost,missing.margin,missing.capital,
      april.summary.margin,april.summary.paid,april.summary.reconciled],['10',null,null,null,null,'10',true]);
    // An imported payment can be reconciled as tender even without its former pricing policy.
    // No new split posting or split refund is enabled by this reader.
    const store = { tenantId,storeId:tenantId };
    await owner.order.create({data:{...store,customerId:customer.id,shiftId:shift.id,totalAmount:100,status:'completed',
      paymentStatus:'paid',businessDate:new Date('2024-05-01'),createdAt:new Date('2024-05-01'),
      payments:{create:[{...store,method:'CASH',amount:60},{...store,method:'CARD',amount:40}]},
      items:{create:{...store,productId:oldProduct.id,quantity:1,unitPrice:100}}}});
    const may = await get('/reports/posted-margin?period=2024-05');
    assert.deepEqual([may.summary.paid,may.summary.netCash,may.summary.sales,may.summary.margin],['100','60',null,null]);
    console.log('POSTED_SOURCE_CONTROLS',JSON.stringify({missing:missing.saleCost, legacySplitPaid:may.summary.paid,
      legacySplitCash:may.summary.netCash, legacySplitMargin:may.summary.margin}));
    console.log('POSTED_TURNOVER',JSON.stringify(feb.summary));
    console.log('POSTED_NEGATIVES', 'mixed costs, ambiguous partial return, legacy refund, both orphan refund flags, stale paid flag, changed tender, projection drift, three revoked grants, scope, pagination');
    // A report reader receives only the aggregate, never access to orders.
    await owner.rolePermission.deleteMany({where:{roleId:role.id,
      permissionId:{in:[grants.get('read:orders')!,grants.get('create:orders')!]}}});
    const limited = (await request(app).post(prefix+'/auth/login').send({email,password}).expect(200)).body.data.accessToken;
    await request(app).get(prefix+'/orders').set('Authorization','Bearer '+limited).expect(403);
    await request(app).post(prefix+'/orders').set('Authorization','Bearer '+limited)
      .send({customerId:customer.id,items:lines}).expect(403);
    const limitedReport = (await request(app).get(prefix+route).set('Authorization','Bearer '+limited).expect(200)).body.data;
    assert.equal(limitedReport.summary.pendingUnpaidOrders,1);
    for (const text of [pending.id, sale.id, customer.id, actor.id, allocation.id, options.payments[0].paymentId,
      'FOREIGN_PRODUCT', 'sourceMovements', 'orderNumber', 'cost_evidence', 'costEvidence', 'events']) {
      assert(!JSON.stringify(limitedReport).includes(text));
    }
    await download(route,limitedReport,limited);
    console.log('POSTED_WORKBOOK', 'verified literal text, exact amount, real zero, unknown, page 2 and scoped monthly totals');
    console.log('POSTED_SCOPE', 'three revoked grants, actor and scope mismatches, changed results, aggregate-only reader');
    // Inject the historical order only after the clean leap-month control
    // (including its UI download when enabled). The API leg runs in both modes.
    const verifyMissingLines = async () => {
      const path = '/reports/posted-margin?period=2024-02&sort=inactive';
      const read = async (url: string) => (await request(app).get(prefix+url)
        .set('Authorization','Bearer '+limited).expect(200)).body.data;
      const before = await read(path);
      assert.equal(before.pageFingerprint,feb.pageFingerprint);
      await paidWithoutLines('2024-02-29');
      const mixed = await read(path);
      assert.notEqual(mixed.pageFingerprint,before.pageFingerprint);
      await exportRequest(path,before.pageFingerprint,limited).expect(409);
      assert.deepEqual(mixed.days,[{businessDate:'2024-02-29',paid:'33.0001',paidBack:'0',netCash:'33.0001',
        unresolvedOrders:0,closeStatus:'UNCLOSED'}]);
      const s = mixed.summary;
      assert.deepEqual([s.paid,s.netCash,s.openingCapital,s.capital,s.sales,s.saleCost,s.margin,s.turnover,
        s.inactiveCapital,s.reconciled],['33.0001','33.0001','90','82',null,null,null,null,null,false]);
      // ORDER BY inactive DESC NULLS LAST puts the known zero before unknown.
      assert.deepEqual(mixed.items,[feb.items[1],{...feb.items[0],inactiveCapital:null}]);
      assert.deepEqual([mixed.items[0].sku,mixed.items[0].quantity,mixed.items[0].margin,
        mixed.items[0].inactiveCapital,mixed.items[1].sku,mixed.items[1].capital],
        ['TURN','2','12','0','IDLE','50']);
      await download(path,mixed,limited);
      const second = await read(path+'&limit=1&page=2');
      assert.deepEqual(second.items,[mixed.items[1]]);
      assert.deepEqual(second.summary,s);
      assert.equal((await read('/reports/posted-margin?period=2024-03')).pageFingerprint,afterReturn.pageFingerprint);
      console.log('POSTED_MIXED_NO_LINES',JSON.stringify({summary:s,days:mixed.days,
        turnover:mixed.items[0].turnover,turn:mixed.items[0].inactiveCapital,idle:mixed.items[1].inactiveCapital}));
    };
    if (process.env.POSTED_BROWSER) {
      const browserScript = './posted-margin-browser.mjs';
      const { verifyPostedMargin } = await import(browserScript);
      await verifyPostedMargin(app,email,password,() => owner.rolePermission.deleteMany({
        where:{ roleId:role.id, permissionId:grants.get('read:products')! },
      }), () => owner.product.update({where:{id:product.id},data:{name:'合成歷史成本商品（改名）'}}),
        compareWorkbook, verifyMissingLines);
    } else {
      await verifyMissingLines();
    }
    console.log('POSTED_MARGIN_PASS');
  } finally {
    await owner.$disconnect();
    await basePrisma.$disconnect();
  }
}
fixture().catch(error => { console.error(error); process.exitCode=1; });
