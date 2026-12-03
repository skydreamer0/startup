import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { taipeiBusinessDay } from '../lib/business-day';
import { seedRecoveryFixture, syntheticDatabaseUrl } from './helpers/checkout-http-fixture';

const ownerUrl = process.env.WAVE2_FLOW_OWNER_DATABASE_URL;
const admin = '/api/v1/admin';
const stock = admin + '/inventory/operations';
describe.skipIf(!ownerUrl)('Wave 2 synthetic store journey on HTTP and PostgreSQL', () => {
  it('orders 10, receives 8+2, sells 3, refunds 20, inspects one return and closes at 40', async () => {
    const seedUrl = syntheticDatabaseUrl(ownerUrl!);
    const runtimeUrl = new URL(process.env.DATABASE_URL!);
    expect(seedUrl.pathname).toBe('/checkout_http_recovery_wave2_flow');
    expect([runtimeUrl.host, runtimeUrl.pathname, runtimeUrl.username])
      .toEqual([seedUrl.host, seedUrl.pathname, 'wave2_runtime']);
    expect(process.env.NODE_ENV).toBe('test');
    expect(process.env.PHARMACY_FINANCE_PROFILE).toBe('TEST_ONLY_V1');
    expect(process.env.PHARMACY_RETURN_RELEASE_POLICY).toBe('TEST_ONLY_D05_V1');

    const owner = new PrismaClient({ datasourceUrl: seedUrl.href });
    const runtime = new PrismaClient();
    try {
      expect(await runtime.$queryRaw`SELECT rolsuper, rolbypassrls, current_user = pg_get_userbyid(datdba) AS owns_database
        FROM pg_roles, pg_database WHERE rolname=current_user AND datname=current_database()`)
        .toEqual([{ rolsuper: false, rolbypassrls: false, owns_database: false }]);
      const f = await seedRecoveryFixture(seedUrl.href, 'wave2_flow');
      const role = await owner.role.findFirstOrThrow({ where: { tenantId: f.tenantId, name: 'Synthetic cashier' } });
      for (const [action, resource] of [['read', 'shifts'], ['manage', 'shifts'], ['read', 'products'], ['update', 'products'],
        ['create', 'products'], ['release', 'product_batches'], ['read', 'orders'], ['create', 'orders'], ['register', 'refund']]) {
        const p = await owner.permission.upsert({ where: { action_resource: { action, resource } },
          create: { action, resource }, update: {} });
        await owner.rolePermission.create({ data: { roleId: role.id, permissionId: p.id } });
      }
      const product = await owner.product.create({ data: { tenantId: f.tenantId, sku: 'WAVE2-FLOW', name: '合成商品',
        retailPrice: '20', costPrice: '10' } });
      const loc = await owner.stockLocation.create({ data: { tenantId: f.tenantId, storeId: f.tenantId, name: 'Shelf', code: 'SYNTH-FLOW' } });
      const app = (await import('../app')).default;
      const day = taipeiBusinessDay().date;
      const login = (await request(app).post(admin + '/pos/staff-login').send({ employeeCode: f.employeeCode }).expect(200)).body.data.accessToken;
      const bearer = 'Bearer ' + login;
      const read = async (path: string) => (await request(app).get(path).set('Authorization', bearer).expect(200)).body.data;
      const write = async (path: string, payload: object, status = 200) =>
        (await request(app).post(path).set('Authorization', bearer).send(payload).expect(status)).body.data;
      const command = (path: string, payload: object) => write(stock + path, { commandId: randomUUID(), ...payload });
      const workspace = () => read(stock + '/workspace?productId=' + product.id);

      const line = await command('/purchase-lines', { productId: product.id, stockLocationId: loc.id, orderedQuantity: 10 });
      const draft = { purchaseLineId: line.id, lineRevision: 1, batchNumber: 'FLOW-LOT', expiryDate: '2099-01-01T00:00:00.000Z',
        unitCost: '10.0000', delivered: 8, released: 7, quarantined: 1, pending: 0, rejected: 0, sourceRevision: 'FLOW-A' };
      const first = await command('/receipt-approvals', draft);
      const delivery = { commandId: randomUUID(), approvalId: first.id };
      expect(await write(stock + '/deliveries', delivery)).toEqual(await write(stock + '/deliveries', delivery));

      const sale = await write(admin + '/pos/checkout', { commandId: randomUUID(), shiftId: f.shiftId,
        cartItems: [{ productId: product.id, quantity: 3 }], paymentMethod: 'CASH' }, 201);
      expect(sale.totalAmount).toBe('60');
      const allocation = await owner.saleBatchAllocation.findFirstOrThrow({ where: { tenantId: f.tenantId, orderId: sale.id } });

      const second = await command('/receipt-approvals', { ...draft, lineRevision: 2, sourceRevision: 'FLOW-B',
        unitCost: '12.0000', delivered: 2, released: 2, quarantined: 0 });
      await command('/deliveries', { approvalId: second.id });

      const options = await read(admin + '/pos/orders/' + sale.id + '/refund-options');
      const refund = { payloadVersion: 2, expectedRevision: 0, policyVersion: 'TEST_ONLY_V1', commandId: randomUUID(),
        orderId: sale.id, orderItemId: options.lines[0].orderItemId, paymentId: options.payments[0].paymentId,
        amount: '20', quantity: '1', reason: 'Synthetic partial refund' };
      const before = (await workspace()).balances;
      const posted = await write(admin + '/pos/refund-commands', refund, 201);
      expect(posted.result).toMatchObject({ amount: '20', remainingAmount: '40' });
      expect(await write(admin + '/pos/refund-commands', refund, 201)).toEqual(posted);
      expect((await workspace()).balances).toEqual(before);

      const ret = await command('/returns', { allocationId: allocation.id, stockLocationId: loc.id, observedBatchId: allocation.batchId,
        quantity: 1, reason: 'Synthetic observed unit' });
      expect((await workspace()).balances).toEqual(expect.arrayContaining([
        expect.objectContaining({ disposition: 'QUARANTINE', quantity: 2 })]));
      await command('/return-releases', { returnId: ret.id, quantity: 1, reason: 'Synthetic inspection completed' });
      const end = await workspace();
      expect(end.balances).toEqual(expect.arrayContaining([expect.objectContaining({ disposition: 'RELEASED', quantity: 7 }),
        expect.objectContaining({ disposition: 'QUARANTINE', quantity: 1 })]));
      expect(end.costLayers.map((c: { unitCost: string; quantity: number }) => [c.unitCost, c.quantity]))
        .toEqual([['12.0000', 2], ['10.0000', 8]]);
      expect(await owner.productBatch.count({ where: { tenantId: f.tenantId, productId: product.id } })).toBe(1);
      expect((await owner.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity).toBe(8);
      expect((await read(stock + '/ledger-replay/' + product.id)).matches).toBe(true);

      const dayPath = admin + '/daily-settlements/v2/store-days/' + day;
      const preview = await read(dayPath);
      expect(preview).toMatchObject({ paid: '60', refunded: '20', netCash: '40', unresolved: 0, total: 2,
        events: expect.arrayContaining([expect.objectContaining({ kind: 'PAYMENT', orderId: sale.id, amount: '60' }),
          expect.objectContaining({ kind: 'REFUND', orderId: sale.id, amount: '20' })]) });
      const close = await write(dayPath + '/close', { fingerprint: preview.fingerprint });
      expect(close.closedId).toBeTruthy();
      expect(await write(dayPath + '/close', { fingerprint: preview.fingerprint })).toEqual(close);
      expect(await read(dayPath)).toEqual(close);
    } finally {
      await owner.$disconnect();
      await runtime.$disconnect();
      await (await import('../lib/prisma')).basePrisma.$disconnect();
    }
  }, 40_000);
});
