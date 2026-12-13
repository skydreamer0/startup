import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
    for (const [action, resource] of [['read','shifts'], ['manage','shifts'], ['read','reports']]) {
      const p = await db.permission.create({ data: { action, resource } });
      await db.rolePermission.create({ data: { roleId: role.id, permissionId: p.id } });
    }
    await db.product.update({ where: { id: fixture.productId }, data: { retailPrice: '20' } });
    app = (await import('../app')).default;
    token = await login(fixture.employeeCode);
    peer = await login(peers.find(p => p.label === 'coworker')!.employeeCode);
  });
  afterAll(async () => {
    await db?.$disconnect();
    if (typeof app !== 'undefined') await (await import('../lib/prisma')).basePrisma.$disconnect();
  });

  it('keeps the v1 receipt frozen; rolls back faults and bounds concurrent monetary refunds without stock effects', async () => {
    // Control only the business clock (not auth expiry, HTTP, Prisma or DB time).
    const clock = vi.spyOn(await import('../lib/business-day'), 'systemClock');
    clock.mockReturnValue(new Date('2026-01-31T15:59:59.999Z'));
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
    const refundShift = await db.shift.create({ data: { tenantId: fixture.tenantId, staffId: fixture.staffId,
      openedAt: new Date('2026-01-31T15:59:59.998Z') } });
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

    clock.mockReturnValue(new Date('2026-01-31T16:00:00.000Z'));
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
    const admin = '/api/v1/admin';
    const auth = 'Bearer ' + token;
    const persistAndRead = async (id: string, day: string, expected: object) => {
      const calculation = await settle(id);
      const saved = (await request(app).post(admin + '/daily-settlements').set('Authorization', auth)
        .send({ ...calculation, date: day + 'T00:00:00.000Z' }).expect(201)).body.data;
      expect(saved).toMatchObject(expected);
      const fetched = (await request(app).get(admin + '/daily-settlements/' + saved.id)
        .set('Authorization', auth).expect(200)).body.data;
      expect(fetched).toMatchObject({ id: saved.id, ...expected });
    };
    const cashflow = async (period: string) => (await request(app).get(admin + '/reports/cashflow?period=' + period)
      .set('Authorization', auth).expect(200)).body.data;
    await persistAndRead(fixture.shiftId, '2026-01-31', { totalOrders: 1, totalSales: '60', cashAmount: '60' });
    await persistAndRead(refundShift.id, '2026-02-01', { totalOrders: 0, totalSales: '-20', cashAmount: '-20', cardAmount: '0' });
    expect(await report(refundShift.id)).toMatchObject({ paymentBreakdown: { CASH: -20 } });
    expect(await cashflow('2026-01')).toMatchObject({ operatingInflows: 60, operatingOutflows: 0, netCashFlow: 60 });
    expect(await cashflow('2026-02')).toMatchObject({ operatingInflows: 0, operatingOutflows: 20, netCashFlow: -20 });
    const row = await db.refundFact.findFirstOrThrow();
    expect(row).toMatchObject({ orderId: sale.id, orderItemId: sale.items[0].id, paymentId: sale.payments[0].id,
      shiftId: refundShift.id, actorId: fixture.staffId, storeId: fixture.tenantId, method: 'CASH', policyVersion: 'TEST_ONLY_V1' });
    expect((await get(optionsPath).expect(200)).body.data).toMatchObject({ remainingAmount: '40', revision: 1,
      lines: [{ remainingQuantity: '2' }], payments: [{ remainingAmount: '40' }] });
    expect(await stock()).toBe(initialStock);
    // A staff-code login is not a policy officer when the test profile
    // disappears. Deny *both* reads and writes until authority is restored.
    delete process.env.PHARMACY_FINANCE_PROFILE;
    try {
      await get(endpoint + '/' + command.commandId).expect(403);
      await post(endpoint, command).expect(403);
      await post(endpoint, { ...command, expectedRevision: 1, commandId: randomUUID() }).expect(403);
    } finally { process.env.PHARMACY_FINANCE_PROFILE = 'TEST_ONLY_V1'; }
    expect((await post(endpoint, command).expect(201)).body).toEqual(first.body);

    // A partially restored status, digest or receipt cannot release a new
    // monetary balance, nor turn an ambiguous retry into a second fact.
    const originalOrder = await db.order.findUniqueOrThrow({ where: { id: sale.id } });
    const commandRow = await db.checkoutCommand.findFirstOrThrow({ where: { commandId: command.commandId, kind: 'SALE_REFUND' } });
    const uncertain = async () => {
      const nextId = randomUUID();
      const blocked = await get(optionsPath).expect(409);
      expect(blocked.body.error.code).toBe('REFUND_SOURCE_UNSUPPORTED');
      const attempted = await post(endpoint, { ...command, expectedRevision: 1, commandId: nextId }).expect(409);
      expect(attempted.body.error.code).toBe('REFUND_SOURCE_UNSUPPORTED');
      expect((await get(endpoint + '/' + command.commandId).expect(200)).body.data)
        .toEqual({ commandId: command.commandId, status: 'UNKNOWN' });
      expect((await post(endpoint, command).expect(503)).body.error.code).toBe('COMMAND_UNKNOWN');
      expect(await db.checkoutCommand.count({ where: { commandId: nextId } })).toBe(0);
      expect(await db.refundFact.findMany()).toEqual([row]);
      expect(await stock()).toBe(initialStock);
    };
    try {
      for (const paymentStatus of ['paid', 'refunded']) {
        await db.order.update({ where: { id: sale.id }, data: { paymentStatus } });
        await uncertain();
      }
    } finally {
      await db.order.update({ where: { id: sale.id }, data: {
        paymentStatus: originalOrder.paymentStatus, updatedAt: originalOrder.updatedAt,
      } });
    }
    try {
      await db.checkoutCommand.update({ where: { id: commandRow.id }, data: { payloadHash: '0'.repeat(64) } });
      await uncertain();
      await db.checkoutCommand.update({ where: { id: commandRow.id }, data: {
        payloadHash: commandRow.payloadHash, result: { ...first.body.data.result, remainingAmount: '40.0001' },
      } });
      await uncertain();
    } finally {
      await db.checkoutCommand.update({ where: { id: commandRow.id },
        data: { payloadHash: commandRow.payloadHash, result: first.body.data.result } });
    }
    expect((await get(endpoint + '/' + command.commandId).expect(200)).body).toEqual(first.body);

    const last = { ...command, expectedRevision: 1, amount: '40', quantity: '2' };
    const raced = await Promise.all([post(endpoint, { ...last, commandId: randomUUID() }), post(endpoint, { ...last, commandId: randomUUID() })]);
    expect(raced.map(r => r.status).sort()).toEqual([201, 409]);
    expect((await get(optionsPath).expect(200)).body.data.remainingAmount).toBe('0');
    expect(await db.refundFact.count()).toBe(2);
    expect((await get(endpoint + '/' + command.commandId).expect(200)).body).toEqual(first.body);
    expect((await post(endpoint, command).expect(201)).body).toEqual(first.body);
    expect(await stock()).toBe(initialStock);
    expect((await cashflow('2026-01')).netCashFlow + (await cashflow('2026-02')).netCashFlow).toBe(0);
    expect((await report(fixture.shiftId)).netTotal + (await report(refundShift.id)).netTotal).toBe(0);
    const cardSale = (await post('/checkout', { ...checkout, commandId: randomUUID(), shiftId: refundShift.id,
      paymentMethod: 'CARD', cartItems: [{ productId: fixture.productId, quantity: 2 }] }).expect(201)).body.data;
    const cardOptions = refundOptionsResponse.parse((await get('/orders/' + cardSale.id + '/refund-options').expect(200)).body).data;
    await post(endpoint, { ...command, commandId: randomUUID(), orderId: cardSale.id,
      orderItemId: cardOptions.lines[0].orderItemId, paymentId: cardOptions.payments[0].paymentId }).expect(201);
    // A same-shift card refund reduces net sales/card tender, not cash in the drawer.
    expect(await report(refundShift.id)).toMatchObject({ grossSales: 40, refundCount: 3, refundTotal: 80, netTotal: -40, cashBalance: -60 });
    expect(await settle(refundShift.id)).toMatchObject({ totalOrders: 1, totalSales: -40, cashAmount: -60, cardAmount: 20 });

    expect(await cashflow('2026-02')).toMatchObject({ operatingInflows: 40, operatingOutflows: 80, netCashFlow: -40 });
    expect(await report(refundShift.id)).toMatchObject({ paymentBreakdown: { CARD: 20, CASH: -60 } });
    clock.mockReturnValue(new Date('2026-02-01T16:00:00.000Z'));
    const cardFinal = await post(endpoint, { ...command, commandId: randomUUID(), expectedRevision: 1, orderId: cardSale.id,
      orderItemId: cardOptions.lines[0].orderItemId, paymentId: cardOptions.payments[0].paymentId }).expect(201);
    expect(cardFinal.body.data.result).toMatchObject({ businessDate: '2026-02-02', remainingAmount: '0' });
    expect(await settle(refundShift.id)).toMatchObject({ totalSales: -60, cashAmount: -60, cardAmount: 0 });
    expect(await report(refundShift.id)).toMatchObject({ paymentBreakdown: { CASH: -60, CARD: 0 }, cashBalance: -60 });
    expect(await cashflow('2026-02')).toMatchObject({ operatingInflows: 40, operatingOutflows: 100, netCashFlow: -60 });
    expect((await cashflow('2026-01')).netCashFlow + (await cashflow('2026-02')).netCashFlow).toBe(0);
    const orphan = await db.order.create({ data: { tenantId: fixture.tenantId, shiftId: refundShift.id, status: 'completed',
      paymentStatus: 'paid', paymentMethod: 'CASH', totalAmount: 60,
      customerId: (await db.order.findUniqueOrThrow({ where: { id: sale.id } })).customerId } });
    for (const res of [await request(app).get(admin + '/shifts/' + refundShift.id + '/report').set('Authorization', auth),
      await request(app).post(admin + '/daily-settlements/calculate').set('Authorization', auth).send({ shiftId: refundShift.id })]) {
      expect([res.status, res.body.error.code]).toEqual([409, 'UNRECONCILED_PAYMENT']);
    }
    await db.order.delete({ where: { id: orphan.id } });
    clock.mockRestore();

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
    expect(record).toMatchObject({tenantId,storeId:tenantId,actorId:staffId,payloadVersion:2,resultVersion:1,
      packageProofVersion:1,orderId:sale.id});
    expect(sale).not.toHaveProperty('packageProofVersion');
    // No new unmarked package claim, and no downgrade after a restore.
    await expect(db.checkoutCommand.update({ where: { id: record.id }, data: { packageProofVersion: null } }))
      .rejects.toThrow(/package command proof generation/);
    const unmarked = randomUUID();
    await expect(db.checkoutCommand.create({ data: {
      tenantId, storeId: tenantId, actorId: staffId, commandId: unmarked, kind: 'POS_CHECKOUT',
      payloadVersion: 2, resultVersion: 1, expectedRevision: 0, payloadHash: record.payloadHash,
    } })).rejects.toThrow(/requires a versioned line proof/);
    expect(await db.checkoutCommand.count({ where: { commandId: unmarked } })).toBe(0);
    // A restore that swaps line net amounts still balances the entire order.
    // The fixture owner may perturb only this disposable database. The HTTP
    // application keeps its usual runtime role and must not repair any row.
    const [box, loose] = rows;
    expect(box.netAmount!.equals(loose.netAmount!)).toBe(false);
    const changeNet = (swap: boolean) => db.$transaction([
      db.orderItem.update({ where: { id: box.id }, data: { netAmount: swap ? loose.netAmount : box.netAmount } }),
      db.orderItem.update({ where: { id: loose.id }, data: { netAmount: swap ? box.netAmount : loose.netAmount } }),
    ]);
    const beforeFacts = await db.refundFact.count();
    const beforePayments = await db.orderPayment.count();
    const optionsPath = '/orders/' + sale.id + '/refund-options';
    // The preceding refund scenario revoked the runtime grant. Confirm the
    // authorized control first so this case cannot pass on a role denial.
    const restoredGrant = await db.rolePermission.createMany({ data: [grant], skipDuplicates: true });
    await get(optionsPath).expect(200);
    await changeNet(true);
    try {
      await get(endpoint + '/' + command.commandId).expect(503);
      await post(endpoint, command).expect(503);
      const blocked = await get(optionsPath).expect(409);
      expect(blocked.body.error.code).toBe('REFUND_SOURCE_UNSUPPORTED');
      const refundId = randomUUID();
      const attempted = await post('/refund-commands', {
        payloadVersion: 2, expectedRevision: 0, policyVersion: 'TEST_ONLY_V1', commandId: refundId,
        orderId: sale.id, orderItemId: loose.id, paymentId: sale.payments[0].id, amount: box.netAmount!.toFixed(), quantity: '1',
        reason: '合成明細錯置',
      }).expect(409);
      expect(attempted.body.error.code).toBe('REFUND_SOURCE_UNSUPPORTED');
      expect(await db.checkoutCommand.count({ where: { commandId: refundId } })).toBe(0);
      expect(await db.refundFact.count()).toBe(beforeFacts);
      expect(await db.orderPayment.count()).toBe(beforePayments);
      expect(await gross()).toBe(before - 3);
    } finally {
      await changeNet(false);
      if (restoredGrant.count) await db.rolePermission.delete({ where: { roleId_permissionId: grant } });
    }
    const auditKey = { tenantId, storeId: tenantId, commandId: command.commandId, action: 'POS_PACKAGE_POST' };
    const checks = await db.auditLog.findMany({ where: auditKey });
    expect(checks).toHaveLength(1);
    expect(JSON.parse(checks[0].newValue!)).toEqual({ version: 1, packageDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const snapshot = { packageRevisionId: revision.id, packageCount: 1, unitsPerPackage: 2, stockUnitAtSale: '片' };
    const lost = { packageRevisionId: null, packageCount: null, unitsPerPackage: null, stockUnitAtSale: null };
    for (const changed of [lost, { ...snapshot, packageCount: 2, unitsPerPackage: 1 }, { ...snapshot, stockUnitAtSale: '瓶' }]) {
      await db.orderItem.update({ where: { id: box.id }, data: changed });
      try {
        await get(endpoint + '/' + command.commandId).expect(503);
        await post(endpoint, command).expect(503);
        expect(await db.checkoutCommand.findFirstOrThrow({ where: { commandId: command.commandId } })).toEqual(record);
        expect(await gross()).toBe(before - 3);
      } finally { await db.orderItem.update({ where: { id: box.id }, data: snapshot }); }
    }
    await db.productPackageRevision.update({where:{id:revision.id},data:{retiredAt:new Date(),retiredById:staffId,retirementReason:'TEST_ONLY'}});
    expect((await post(endpoint,command).expect(201)).body.data).toEqual(sale);
    expect((await get(endpoint+'/'+command.commandId).expect(200)).body.data).toMatchObject({status:'SUCCEEDED',result:sale,payloadHash:record.payloadHash});
    expect((await get('/checkout-commands/'+command.commandId).expect(200)).body.data.status).toBe('UNKNOWN');
    expect((await get(endpoint+'/'+command.commandId,peer).expect(200)).body.data.status).toBe('UNKNOWN');
    await post(endpoint,{...command,cartItems:[{...command.cartItems[0],packageCount:2}]}).expect(409);
    expect(await db.auditLog.findMany({ where: auditKey })).toEqual(checks);
    const retired = await post(endpoint,{...command,commandId:randomUUID()}).expect(409);
    expect(retired.body.error).toMatchObject({code:'PACKAGE_REVISION_UNAVAILABLE',command:{outcomeStatus:'REJECTED'}});
    expect(await gross()).toBe(before-3);
  });
});
