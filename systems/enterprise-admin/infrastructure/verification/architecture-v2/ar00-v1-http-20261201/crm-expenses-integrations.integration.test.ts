import { createHmac, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import app from '../app';
import { signAccessToken } from '../lib/jwt';
import { basePrisma as db } from '../lib/prisma';
import { MockProvider } from '../modules/accounting/providers/mock.provider';

if (!process.env.AR00_OWNED_DATABASE_URL || process.env.AR00_OWNED_DATABASE_URL !== process.env.DATABASE_URL ||
    process.env.AR00_BASELINE_HEAD !== '671fedf7f2b2f39ecaf4f63210f439861b6bf8ff' ||
    !process.env.LINE_CHANNEL_SECRET || process.env.LINE_CHANNEL_ACCESS_TOKEN) {
    throw new Error('Run this overlay using run-owned.py on the frozen product subject');
}

describe('AR-00 normal CRM, expense and integration writer effects', () => {
    const tenantId = randomUUID();
    const prefix = '/api/v1/admin';
    const expense = { type: 'OTHER', amount: 12.25, period: '2026-12', description: 'Synthetic operating expense' };
    let auth: { Authorization: string };

    beforeAll(async () => {
        await db.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'AR00 synthetic tenant',
            plan: 'pro', settings: JSON.stringify({ accountingProvider: 'mock' }) } });
        const actor = await db.user.create({ data: { tenantId, email: tenantId + '@example.test',
            fullName: 'Synthetic clerk', passwordHash: 'unused' } });
        auth = { Authorization: 'Bearer ' + signAccessToken({ userId: actor.id, tenantId, email: actor.email, plan: 'pro',
            permissions: ['manage:crm', 'manage:reports', 'manage:accounting'] }) };
    });

    afterAll(async () => {
        try {
            expect(await db.inventoryTransaction.count({ where: { tenantId } })).toBe(0);
            expect(await db.orderPayment.count({ where: { tenantId } })).toBe(0);
            expect(await db.order.count({ where: { tenantId } })).toBe(0);
        } finally {
            await db.tenant.deleteMany({ where: { id: tenantId } });
            await db.$disconnect();
        }
    });

    it('updates only the named customer metadata and retains purchase facts', async () => {
        const before = await db.customer.create({ data: { tenantId, name: 'Synthetic customer' } });
        const response = await request(app).put(prefix + '/crm/customers/' + before.id).set(auth).send({ name: 'Revised name' });
        expect(response.status).toBe(200);
        const after = await db.customer.findUniqueOrThrow({ where: { id: before.id } });
        expect(after).toEqual({ ...before, name: 'Revised name', updatedAt: after.updatedAt });
    });

    it('records an in-store interaction and updates the same customer engagement timestamp', async () => {
        const before = await db.customer.create({ data: { tenantId, name: 'Synthetic visitor' } });
        const form = { type: 'STORE_VISIT', content: 'Synthetic interaction' };
        const response = await request(app).post(prefix + '/crm/customers/' + before.id + '/interactions').set(auth).send(form);
        expect(response.status).toBe(201);
        expect(await db.interaction.findMany({ where: { customerId: before.id } })).toEqual([
            expect.objectContaining({ ...form, customerId: before.id, tenantId, id: response.body.data.id }),
        ]);
        const after = await db.customer.findUniqueOrThrow({ where: { id: before.id } });
        expect(after.lastInteractionDate).toBeInstanceOf(Date);
        expect(after).toEqual({ ...before, lastInteractionDate: after.lastInteractionDate, updatedAt: after.updatedAt });
    });

    it('creates an ordinary expense in the actor tenant with the submitted period and amount', async () => {
        const response = await request(app).post(prefix + '/expenses').set(auth).send(expense);
        expect(response.status).toBe(201);
        const row = await db.expense.findUniqueOrThrow({ where: { id: response.body.data.id } });
        expect({ ...row, amount: row.amount.toString() }).toMatchObject({ ...expense, tenantId, amount: '12.25' });
    });

    it('updates only the submitted expense fields', async () => {
        const before = await db.expense.create({ data: { ...expense, tenantId } });
        const response = await request(app).put(prefix + '/expenses/' + before.id).set(auth).send({ description: 'Revised fixture' });
        expect(response.status).toBe(200);
        expect(await db.expense.findUniqueOrThrow({ where: { id: before.id } })).toEqual({ ...before, description: 'Revised fixture' });
    });

    it('deletes an owned expense without removing the control row', async () => {
        const before = await db.expense.create({ data: { ...expense, tenantId } });
        const control = await db.expense.create({ data: { ...expense, tenantId } });
        const response = await request(app).delete(prefix + '/expenses/' + before.id).set(auth);
        expect(response.status).toBe(200);
        expect(await db.expense.findUnique({ where: { id: before.id } })).toBeNull();
        expect(await db.expense.findUniqueOrThrow({ where: { id: control.id } })).toEqual(control);
    });

    it('records a failed local provider attempt then reuses a successful expense sync on retry', async () => {
        const row = await db.expense.create({ data: { ...expense, tenantId } });
        const path = prefix + '/accounting/sync/expenses/' + row.id;
        const provider = vi.spyOn(MockProvider.prototype, 'syncExpense');
        try {
            provider.mockRejectedValueOnce(new Error('Synthetic provider unavailable'));
            expect((await request(app).post(path).set(auth)).status).toBe(500);
            const accepted = await request(app).post(path).set(auth);
            const repeated = await request(app).post(path).set(auth);
            expect(accepted.status).toBe(200);
            expect(accepted.body.data.alreadySynced).toBe(false);
            expect(repeated.status).toBe(200);
            expect(repeated.body.data.alreadySynced).toBe(true);
            expect(repeated.body.data.log.id).toBe(accepted.body.data.log.id);
            expect(provider).toHaveBeenCalledTimes(2);
            const rows = await db.accountingSyncLog.findMany({ where: { tenantId, entityType: 'expense', entityId: row.id } });
            expect(rows.map(log => log.status).sort()).toEqual(['failed', 'synced']);
            expect(rows.every(log => log.provider === 'mock')).toBe(true);
            expect(await db.expense.findUniqueOrThrow({ where: { id: row.id } })).toEqual(row);
        } finally {
            provider.mockRestore();
        }
    });

    it('rejects an unsigned event and acknowledges a signed synthetic LINE event with no customer or broadcast write', async () => {
        const body = JSON.stringify({ events: [{ type: 'follow', source: { type: 'user', userId: 'synthetic-user' } }] });
        const path = prefix + '/line/webhook';
        const before = await db.customer.findMany({ where: { tenantId }, orderBy: { id: 'asc' } });
        const send = () => request(app).post(path).set('x-tenant-id', tenantId).type('json');
        expect((await send().send(body)).status).toBe(401);
        const signature = createHmac('sha256', process.env.LINE_CHANNEL_SECRET!).update(body).digest('base64');
        const accepted = await send().set('x-line-signature', signature).send(body);
        expect(accepted.status).toBe(200);
        expect(accepted.body.data).toEqual({ processed: 1 });
        expect(await db.customer.findMany({ where: { tenantId }, orderBy: { id: 'asc' } })).toEqual(before);
        expect(await db.messageBroadcast.count({ where: { tenantId } })).toBe(0);
    });
});
