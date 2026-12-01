import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import app from '../app';
import { basePrisma as db } from '../lib/prisma';
import { signAccessToken } from '../lib/jwt';

const tenantId = randomUUID();
let staffId: string;
let auth: { Authorization: string };
const api = '/api/v1/admin';

beforeAll(async () => {
  if (!process.env.AR00_OWNED_DATABASE_URL || process.env.DATABASE_URL !== process.env.AR00_OWNED_DATABASE_URL
    || process.env.AR00_BASELINE_HEAD !== '671fedf7f2b2f39ecaf4f63210f439861b6bf8ff') {
    throw new Error('Run this historical overlay through run-owned.py');
  }
  await db.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'Synthetic operations tenant' } });
  const staff = await db.user.create({ data: {
    tenantId, fullName: 'Synthetic operator', email: tenantId + '@example.test', passwordHash: 'unused',
  } });
  staffId = staff.id;
  auth = { Authorization: 'Bearer ' + signAccessToken({ tenantId, userId: staffId, email: staff.email,
    permissions: ['manage:shifts', 'read:shifts', 'update:orders'] }) };
});
afterAll(async () => { await db.$disconnect(); });

describe('AR-00 operations HTTP commands on the frozen product', () => {
  it('opens a shift with the assigned operator and counted starting cash', async () => {
    const open = await request(app).post(api + '/shifts').set(auth).send({ staffId, openingCash: 120 });
    expect(open.status).toBe(201);
    expect(await db.shift.findUniqueOrThrow({ where: { id: open.body.data.id } }))
      .toMatchObject({ staffId, tenantId, status: 'OPEN' });
    expect(Number(open.body.data.openingCash)).toBe(120);
    expect((await request(app).post(api + '/shifts').set(auth).send({ staffId, openingCash: 120 })).status).toBe(400);
  });

  it('deletes an empty closed shift and preserves other shifts', async () => {
    const shift = await db.shift.create({ data: { tenantId, staffId, status: 'CLOSED', closedAt: new Date() } });
    const count = await db.shift.count({ where: { tenantId } });
    expect((await request(app).delete(api + '/shifts/' + shift.id).set(auth)).status).toBe(200);
    expect(await db.shift.findUnique({ where: { id: shift.id } })).toBeNull();
    expect(await db.shift.count({ where: { tenantId } })).toBe(count - 1);
  });

  it('saves an unconfirmed shift settlement draft with the submitted payment amounts', async () => {
    const shift = await db.shift.create({ data: { tenantId, staffId, status: 'CLOSED', closedAt: new Date() } });
    const values = { shiftId: shift.id, date: '2026-11-07T00:00:00Z', totalSales: 65, totalOrders: 2,
      cashAmount: 40, cardAmount: 25, linePayAmount: 0, otherAmount: 0 };
    const created = await request(app).post(api + '/daily-settlements').set(auth).send(values);
    expect(created.status).toBe(201);
    const stored = await db.dailySettlement.findUniqueOrThrow({ where: { id: created.body.data.id } });
    expect(stored).toMatchObject({ tenantId, shiftId: shift.id, totalOrders: 2, confirmedAt: null });
    expect([stored.totalSales, stored.cashAmount, stored.cardAmount, stored.linePayAmount, stored.otherAmount].map(Number))
      .toEqual([65, 40, 25, 0, 0]);
  });

  it('changes a general order delivery status without a second inventory or payment write', async () => {
    const customer = await db.customer.create({ data: { tenantId, name: 'Synthetic customer' } });
    const order = await db.order.create({ data: { tenantId, customerId: customer.id, totalAmount: 20, status: 'pending' } });
    const before = async () => Promise.all([db.inventoryTransaction.count({ where: { tenantId } }),
      db.orderPayment.count({ where: { tenantId } })]);
    const counts = await before();
    const changed = await request(app).patch(api + '/orders/' + order.id + '/status').set(auth).send({ status: 'shipped' });
    expect(changed.status).toBe(200);
    expect(await db.order.findUniqueOrThrow({ where: { id: order.id } }))
      .toMatchObject({ tenantId, status: 'shipped', paymentStatus: 'unpaid' });
    expect(await before()).toEqual(counts);
  });
});
