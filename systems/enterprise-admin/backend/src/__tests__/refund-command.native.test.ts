import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { seedRecoveryFixture, seedRecoveryScopePeers, syntheticDatabaseUrl } from './helpers/checkout-http-fixture';
import { refundCommandResponse, refundOptionsResponse } from '../application/refund/refund.schema.generated';

const url = process.env.REFUND_TEST_DATABASE_URL;
describe.skipIf(!url)('Synthetic refund commands on PostgreSQL', () => {
  let db: PrismaClient;
  let app: typeof import('../app').default;
  let token: string;
  let peer: string;
  let fixture: Awaited<ReturnType<typeof seedRecoveryFixture>>;
  let grant: { roleId: string; permissionId: string };
  const base = '/api/v1/admin/pos';
  const post = (path: string, body: object, bearer = token) => request(app).post(base + path).set('Authorization', 'Bearer ' + bearer).send(body);
  const get = (path: string, bearer = token) => request(app).get(base + path).set('Authorization', 'Bearer ' + bearer);
  const login = async (employeeCode: string) => (await request(app).post(base + '/staff-login').send({ employeeCode }).expect(200)).body.data.accessToken as string;

  beforeAll(async () => {
    const testDb = syntheticDatabaseUrl(url!);
    expect(testDb.pathname).toBe('/checkout_http_recovery_refund');
    const appDb = new URL(process.env.DATABASE_URL!);
    expect(appDb.username).toBe('refund_runtime');
    expect([appDb.host, appDb.pathname]).toEqual([testDb.host, testDb.pathname]);
    expect(process.env.PHARMACY_FINANCE_PROFILE).toBe('TEST_ONLY_V1');
    fixture = await seedRecoveryFixture(url!, 'refund', PrismaClient, 12);
    const peers = await seedRecoveryScopePeers(url!, fixture);
    db = new PrismaClient({ datasources: { db: { url } } });
    const runtime = new PrismaClient();
    try {
      expect(await runtime.$queryRaw`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user`)
        .toEqual([{ rolsuper: false, rolbypassrls: false }]);
    } finally { await runtime.$disconnect(); }
    const role = await db.role.findFirstOrThrow({ where: { name: 'Synthetic cashier', tenantId: fixture.tenantId } });
    const permission = await db.permission.findUniqueOrThrow({ where: { action_resource: { action: 'register', resource: 'refund' } } });
    expect(await db.rolePermission.count({ where: { permissionId: permission.id } })).toBe(0);
    grant = { roleId: role.id, permissionId: permission.id };
    await db.rolePermission.create({ data: grant });
    for (const action of ['read','manage']) {
      const p = await db.permission.create({ data: { action, resource: 'shifts' } });
      await db.rolePermission.create({ data: { roleId: role.id, permissionId: p.id } });
    }
    await db.product.update({ where: { id: fixture.productId }, data: { retailPrice: '20' } });
    app = (await import('../app')).default;
    token = await login(fixture.employeeCode);
    peer = await login(peers.find(p => p.label === 'coworker')!.employeeCode);
  });
  afterAll(async () => {
    await db?.$disconnect();
    if (app) await (await import('../lib/prisma')).basePrisma.$disconnect();
  });

  it('keeps the v1 receipt frozen; rolls back faults and bounds concurrent monetary refunds without stock effects', async () => {
    const checkout = { commandId: randomUUID(), shiftId: fixture.shiftId, paymentMethod: 'CASH',
      cartItems: [{ productId: fixture.productId, quantity: 3 }] };
    const sale = (await post('/checkout', checkout).expect(201)).body.data;
    expect(sale.totalAmount).toBe('60');
    expect(sale).not.toHaveProperty('storeId');
    expect(sale.items[0]).not.toHaveProperty('netAmount');
    const saleRow = await db.orderItem.findUniqueOrThrow({ where: { id: sale.items[0].id } });
    expect(saleRow.netAmount?.toFixed()).toBe('60');
    const optionsPath = '/orders/' + sale.id + '/refund-options';
    const options = refundOptionsResponse.parse((await get(optionsPath).expect(200)).body).data;
    expect(options).toMatchObject({ revision: 0, remainingAmount: '60', lines: [{ remainingQuantity: '3', remainingAmount: '60' }] });
    const command = { payloadVersion: 2, expectedRevision: 0, policyVersion: 'TEST_ONLY_V1', commandId: randomUUID(),
      orderId: sale.id, orderItemId: options.lines[0].orderItemId, paymentId: options.payments[0].paymentId,
      amount: '20', quantity: '1', reason: '合成單筆退款' };
    const endpoint = '/refund-commands';
    const stock = async () => JSON.stringify(await db.$transaction([
      db.product.findMany(), db.productBatch.findMany(), db.saleBatchAllocation.findMany(), db.inventoryTransaction.findMany(),
      db.stockEntry.findMany(), db.orderPayment.findMany(),
    ]));
    const initialStock = await stock();
    const refundShift = await db.shift.create({ data: { tenantId: fixture.tenantId, staffId: fixture.staffId } });
    const ambiguous = await post(endpoint, command).expect(409);
    expect(ambiguous.body.error.code).toBe('REFUND_SHIFT_REQUIRED');
    await db.shift.updateMany({ where: { tenantId: fixture.tenantId }, data: { status: 'CLOSED' } });
    expect((await post(endpoint, command).expect(409)).body.error.code).toBe('REFUND_SHIFT_REQUIRED');
    await db.shift.update({ where: { id: refundShift.id }, data: { status: 'OPEN' } });
    await post(endpoint, command, peer).expect(403);
    await post(endpoint, { ...command, payloadVersion: 3 }).expect(400);
    await post(endpoint, { ...command, quantity: 'x' }).expect(400);
    await post(endpoint, { ...command, quantity: '4' }).expect(409);
    await post(endpoint, { ...command, amount: '60' }).expect(409);
    await post(endpoint, { ...command, paymentId: randomUUID() }).expect(409);
    await post('/orders/' + sale.id + '/refund', { reason: 'legacy' }).expect(409);
    // Fail after the domain writes, while recording their command outcome.
    await db.$executeRawUnsafe("CREATE FUNCTION test_fail_completion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind = 'SALE_REFUND' AND NEW.status = 'SUCCEEDED' THEN RAISE EXCEPTION 'synthetic completion fault'; END IF; RETURN NEW; END $$");
    await db.$executeRawUnsafe('CREATE TRIGGER test_completion BEFORE UPDATE ON checkout_commands FOR EACH ROW EXECUTE FUNCTION test_fail_completion()');
    try { await post(endpoint, command).expect(500); }
    finally { await db.$executeRawUnsafe('DROP TRIGGER test_completion ON checkout_commands'); }
    expect(await db.refundFact.count()).toBe(0);
    expect(await db.checkoutCommand.count({ where: { kind: 'SALE_REFUND' } })).toBe(0);
    expect((await db.order.findUniqueOrThrow({ where: { id: sale.id } })).paymentStatus).toBe('paid');

    const [first, replay] = await Promise.all([post(endpoint, command).expect(201), post(endpoint, command).expect(201)]);
    const receipt = refundCommandResponse.parse(first.body).data;
    expect(receipt).toMatchObject({ commandId: command.commandId, resultVersion: 2, status: 'SUCCEEDED',
      result: { amount: '20', remainingAmount: '40', quantity: '1', revision: 1 } });
    expect(replay.body).toEqual(first.body);
    expect((await get(endpoint + '/' + command.commandId).expect(200)).body).toEqual(first.body);
    expect((await post('/checkout', checkout).expect(201)).body.data).toEqual(sale);
    expect((await get('/checkout-commands/' + checkout.commandId).expect(200)).body.data.result).toEqual(sale);
    await post(endpoint, { ...command, reason: 'different' }).expect(409);
    await post(endpoint, { ...command, commandId: randomUUID() }).expect(409);
    expect(await db.refundFact.count()).toBe(1);
    const report = async (id: string) => (await request(app).get('/api/v1/admin/shifts/' + id + '/report')
      .set('Authorization', 'Bearer ' + token).expect(200)).body.data;
    const settle = async (id: string) => (await request(app).post('/api/v1/admin/daily-settlements/calculate')
      .set('Authorization', 'Bearer ' + token).send({ shiftId: id }).expect(200)).body.data;
    // The original till collected 60; only the second till paid the 20 back.
    expect(await report(fixture.shiftId)).toMatchObject({ grossSales: 60, refundTotal: 0, netTotal: 60, cashBalance: 60 });
    expect(await settle(fixture.shiftId)).toMatchObject({ totalOrders: 1, totalSales: 60, cashAmount: 60 });
    expect(await report(refundShift.id)).toMatchObject({ grossSales: 0, refundCount: 1, refundTotal: 20, netTotal: -20, cashBalance: -20 });
    expect(await settle(refundShift.id)).toMatchObject({ totalOrders: 0, totalSales: -20, cashAmount: -20 });
    const row = await db.refundFact.findFirstOrThrow();
    expect(row).toMatchObject({ orderId: sale.id, orderItemId: sale.items[0].id, paymentId: sale.payments[0].id,
      shiftId: refundShift.id, actorId: fixture.staffId, storeId: fixture.tenantId, method: 'CASH', policyVersion: 'TEST_ONLY_V1' });
    expect((await get(optionsPath).expect(200)).body.data).toMatchObject({ remainingAmount: '40', revision: 1,
      lines: [{ remainingQuantity: '2' }], payments: [{ remainingAmount: '40' }] });
    expect(await stock()).toBe(initialStock);
    // A profile switch disables new financial writes, while a prior success stays recoverable.
    delete process.env.PHARMACY_FINANCE_PROFILE;
    try {
      expect((await post(endpoint, command).expect(201)).body).toEqual(first.body);
      await post(endpoint, { ...command, expectedRevision: 1, commandId: randomUUID() }).expect(403);
    } finally { process.env.PHARMACY_FINANCE_PROFILE = 'TEST_ONLY_V1'; }

    const last = { ...command, expectedRevision: 1, amount: '40', quantity: '2' };
    const raced = await Promise.all([post(endpoint, { ...last, commandId: randomUUID() }), post(endpoint, { ...last, commandId: randomUUID() })]);
    expect(raced.map(r => r.status).sort()).toEqual([201, 409]);
    expect((await get(optionsPath).expect(200)).body.data.remainingAmount).toBe('0');
    expect(await db.refundFact.count()).toBe(2);
    expect(await stock()).toBe(initialStock);
    const cardSale = (await post('/checkout', { ...checkout, commandId: randomUUID(), shiftId: refundShift.id,
      paymentMethod: 'CARD', cartItems: [{ productId: fixture.productId, quantity: 2 }] }).expect(201)).body.data;
    const cardOptions = refundOptionsResponse.parse((await get('/orders/' + cardSale.id + '/refund-options').expect(200)).body).data;
    await post(endpoint, { ...command, commandId: randomUUID(), orderId: cardSale.id,
      orderItemId: cardOptions.lines[0].orderItemId, paymentId: cardOptions.payments[0].paymentId }).expect(201);
    // A same-shift card refund reduces net sales/card tender, not cash in the drawer.
    expect(await report(refundShift.id)).toMatchObject({ grossSales: 40, refundCount: 3, refundTotal: 80, netTotal: -40, cashBalance: -60 });
    expect(await settle(refundShift.id)).toMatchObject({ totalOrders: 1, totalSales: -40, cashAmount: -60, cardAmount: 20 });

    // The old writer recorded only the order flag. Do not manufacture a tender or drawer.
    await db.order.update({ where: { id: cardSale.id }, data: { status: 'refunded' } });
    await request(app).get('/api/v1/admin/shifts/' + refundShift.id + '/report')
      .set('Authorization', 'Bearer ' + token).expect(409);
    await request(app).post('/api/v1/admin/daily-settlements/calculate')
      .set('Authorization', 'Bearer ' + token).send({ shiftId: refundShift.id }).expect(409);
    await db.rolePermission.delete({ where: { roleId_permissionId: grant } });
    await get(endpoint + '/' + command.commandId).expect(403);
    await post(endpoint, command).expect(403);
  });

  it('rejects a new split tender before any mutation under TEST_ONLY and replays an existing v1 split receipt', async () => {
    const shift = await db.shift.findFirstOrThrow({ where: { staffId: fixture.staffId, status: 'OPEN' } });
    await db.product.update({ where: { id: fixture.productId }, data: { retailPrice: '60' } });
    const command = { commandId: randomUUID(), shiftId: shift.id, paymentMethod: 'CASH',
      payments: [{ method: 'CASH', amount: 20 }, { method: 'CARD', amount: 40 }],
      cartItems: [{ productId: fixture.productId, quantity: 1 }] };
    const state = () => Promise.all([db.order.count(), db.orderPayment.count(), db.checkoutCommand.count(),
      db.inventoryTransaction.count(), db.productBatch.findUniqueOrThrow({ where: { id: fixture.batchId }, select: { quantity: true } })]);
    const before = await state();
    await post('/checkout', command).expect(422);
    expect(await state()).toEqual(before);
    delete process.env.PHARMACY_FINANCE_PROFILE;
    let sale;
    try {
      sale = (await post('/checkout', command).expect(201)).body.data;
    } finally { process.env.PHARMACY_FINANCE_PROFILE = 'TEST_ONLY_V1'; }
    expect(sale.payments).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'CASH', amount: '20' }), expect.objectContaining({ method: 'CARD', amount: '40' })]));
    const saved = await state();
    expect((await post('/checkout', command).expect(201)).body.data).toEqual(sale);
    expect((await get('/checkout-commands/' + command.commandId).expect(200)).body.data.result).toEqual(sale);
    expect(await state()).toEqual(saved);
  });

  it('posts a counted package and loose units once and recovers their original values after retirement', async () => {
    const {tenantId,productId,staffId} = fixture;
    await db.product.update({where:{id:productId},data:{stockUnitLabel:'片'}});
    const revision = await db.$transaction(async tx => {
      const pack = await tx.productPackage.create({data:{tenantId,productId}});
      const row = await tx.productPackageRevision.create({data:{tenantId,packageId:pack.id,revision:1,
        label:'盒',contents:'兩片',unitsPerPackage:2,identifierCount:1,source:'TEST_ONLY',reason:'TEST_ONLY',
        validFrom:new Date('2020-01-01'),actorId:staffId}});
      await tx.productPackageIdentifier.create({data:{tenantId,revisionId:row.id,namespace:'MANUFACTURER',value:'000002'}});
      return row;
    });
    const shift = await db.shift.findFirstOrThrow({where:{staffId,status:'OPEN'}});
    const command = {payloadVersion:2,commandId:randomUUID(),shiftId:shift.id,paymentMethod:'CASH',
      cartItems:[{productId,quantity:2,packageRevisionId:revision.id,packageCount:1},{productId,quantity:1}]};
    const endpoint = '/package-checkouts';
    const gross = async () => (await db.product.findUniqueOrThrow({where:{id:productId}})).stockQuantity;
    const before = await gross();
    await post('/checkout',command).expect(400);
    await post(endpoint,{...command,cartItems:[{...command.cartItems[0],quantity:1}]}).expect(409);
    expect(await gross()).toBe(before);
    expect(await db.checkoutCommand.count({where:{commandId:command.commandId}})).toBe(0);
    const sale = (await post(endpoint,command).expect(201)).body.data;
    expect(await gross()).toBe(before-3);
    const rows = await db.orderItem.findMany({where:{orderId:sale.id},orderBy:{quantity:'desc'}});
    expect(rows).toMatchObject([{packageRevisionId:revision.id,packageCount:1,unitsPerPackage:2,stockUnitAtSale:'片',quantity:2},
      {packageRevisionId:null,packageCount:null,unitsPerPackage:null,quantity:1}]);
    const record = await db.checkoutCommand.findFirstOrThrow({where:{commandId:command.commandId}});
    expect(record).toMatchObject({tenantId,storeId:tenantId,actorId:staffId,payloadVersion:2,resultVersion:1,orderId:sale.id});
    await db.productPackageRevision.update({where:{id:revision.id},data:{retiredAt:new Date(),retiredById:staffId,retirementReason:'TEST_ONLY'}});
    expect((await post(endpoint,command).expect(201)).body.data).toEqual(sale);
    expect((await get(endpoint+'/'+command.commandId).expect(200)).body.data).toMatchObject({status:'SUCCEEDED',result:sale,payloadHash:record.payloadHash});
    expect((await get('/checkout-commands/'+command.commandId).expect(200)).body.data.status).toBe('UNKNOWN');
    expect((await get(endpoint+'/'+command.commandId,peer).expect(200)).body.data.status).toBe('UNKNOWN');
    await post(endpoint,{...command,cartItems:[{...command.cartItems[0],packageCount:2}]}).expect(409);
    const retired = await post(endpoint,{...command,commandId:randomUUID()}).expect(409);
    expect(retired.body.error).toMatchObject({code:'PACKAGE_REVISION_UNAVAILABLE',command:{outcomeStatus:'REJECTED'}});
    expect(await gross()).toBe(before-3);
  });
});
