import type { Server } from 'node:http';
import { once } from 'node:events';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { tenantContext } from '../../../lib/tenant.context';
import { defaultRateLimit } from '../../../middleware/rate-limit.middleware';
import { errorMiddleware } from '../../../middleware/error.middleware';
import crm from '../crm.routes';
import analytics from '../../analytics/analytics.routes';
import accounting from '../../accounting/accounting.routes';
import line from '../../line/line.routes';

// Exercise the real plan, permission, input and output middleware. The subject,
// database services and provider clients are isolated fixtures.
const fixture = vi.hoisted(() => ({
    grants: [] as string[], plan: 'pro', list: vi.fn(), create: vi.fn(), detail: vi.fn(), add: vi.fn(),
    metrics: vi.fn(), update: vi.fn(), rfm: vi.fn(), churn: vi.fn(), forecast: vi.fn(),
    status: vi.fn(), syncOrder: vi.fn(), provider: vi.fn(), syncExpense: vi.fn(),
    signature: vi.fn(), events: vi.fn(), broadcast: vi.fn(), broadcasts: vi.fn(), push: vi.fn(),
}));
vi.mock('../../../middleware/auth.middleware', () => ({
    authMiddleware: ((req, _res, next) => {
        req.user = { userId: 'operator', permissions: fixture.grants, email: 'staff@example.invalid' };
        tenantContext.run({ tenantId: 'store', plan: fixture.plan }, next);
    }) satisfies RequestHandler,
}));
vi.mock('../../inventory/csv.controller', () => ({ CsvController: { exportCustomers: vi.fn() } }));
vi.mock('../crm.service', () => ({ CrmService: {
    getCustomers: fixture.list, getCustomerById: fixture.detail, createCustomer: fixture.create,
    updateCustomer: fixture.update, addInteraction: fixture.add, getRetentionMetrics: fixture.metrics,
} }));
vi.mock('../../analytics/crm-analytics.service', () => ({ CrmAnalyticsService: {
    getRfmSegmentation: fixture.rfm, getChurnRisk: fixture.churn,
} }));
vi.mock('../../analytics/operations-analytics.service', () => ({ OperationsAnalyticsService: {} }));
vi.mock('../../analytics/product-analytics.service', () => ({ ProductAnalyticsService: { getReorderForecast: fixture.forecast } }));
vi.mock('../../accounting/accounting.service', () => ({ AccountingService: {
    getProviderInfo: fixture.provider, getSyncStatus: fixture.status, syncOrder: fixture.syncOrder, syncExpense: fixture.syncExpense,
} }));
vi.mock('../../line/line.service', () => ({ LineService: {
    handleWebhookEvents: fixture.events, pushMessage: fixture.push,
    broadcastToSegment: fixture.broadcast, listBroadcasts: fixture.broadcasts,
} }));
vi.mock('@line/bot-sdk', () => ({ validateSignature: fixture.signature }));
vi.mock('../../../config/env', () => ({ env: { LINE_CHANNEL_SECRET: 'synthetic' } }));

let server: Server;
beforeAll(async () => {
    const app = express();
    app.use(defaultRateLimit);
    app.use(express.json());
    app.use('/crm', crm);
    app.use('/analytics', analytics);
    app.use('/line', line);
    app.use('/accounting', accounting);
    app.use(errorMiddleware);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
});
afterAll(async () => {
    if (!server?.listening) return;
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
});
beforeEach(() => {
    vi.resetAllMocks();
    fixture.grants = [];
    fixture.plan = 'pro';
});
const now = new Date('2026-02-01T08:00:00.000Z');
const customer = {
    tenantId: 'store', id: 'c1', name: 'Synthetic customer', phone: 'QA', lineUid: null, gender: null, birthday: null,
    lastPurchaseDate: now, lastInteractionDate: null, createdAt: now, updatedAt: now,
    totalSpent: 123, purchaseCount: 2, lineUserId: 'PRIVATE_FIELD', privateNote: 'PRIVATE_FIELD',
};

describe('CRM, analytics and integration v1 HTTP projection', () => {
    it('applies original permissions and plans before touching protected inputs or services', async () => {
        await request(server).get('/crm/customers?page=0').expect(403);
        await request(server).post('/crm/customers').send({}).expect(403);
        await request(server).post('/line/broadcast').send({}).expect(403);
        await request(server).post('/accounting/sync/expenses/expense').expect(403);
        fixture.grants = ['read:analytics', 'read:accounting', 'manage:marketing'];
        fixture.plan = 'starter';
        await request(server).get('/analytics/rfm').expect(403);
        await request(server).get('/line/broadcasts').expect(403);
        await request(server).get('/accounting/provider').expect(403);
        for (const service of [fixture.list, fixture.create, fixture.broadcast, fixture.syncExpense, fixture.rfm, fixture.provider]) {
            expect(service).not.toHaveBeenCalled();
        }
    });

    it('supports the selector and old blank filters but refuses repeated inputs and cross-tenant rows', async () => {
        fixture.grants = ['read:crm'];
        const page = { page: 1, limit: 20, total: 1, data: [customer] };
        fixture.list.mockResolvedValueOnce(page).mockResolvedValueOnce({ ...page, data: [{ ...customer, tenantId: 'other' }] });
        const res = await request(server).get('/crm/customers?type=&hasLine=&page=1&limit=20').expect(200);
        expect(res.headers['cache-control']).toContain('no-store');
        expect(res.body.data.data[0]).toMatchObject({ id: 'c1', tenantId: 'store', name: customer.name, phone: 'QA' });
        expect(res.text).not.toContain('PRIVATE_FIELD');
        await request(server).get('/crm/customers?limit=1&limit=1').expect(400);
        await request(server).get('/crm/customers?version=2').expect(400);
        const rejected = await request(server).get('/crm/customers').expect(500);
        expect(rejected.text).not.toContain(customer.name);
        expect(fixture.list).toHaveBeenCalledTimes(2);
        await request(server).post('/crm/customers/c1/interactions').send({ type: 'STORE_VISIT' }).expect(403);
    });

    it('accepts the existing write shapes and refuses unrelated body fields before any command', async () => {
        fixture.grants = ['manage:crm'];
        fixture.create.mockResolvedValue(customer);
        fixture.update.mockResolvedValue(customer);
        fixture.add.mockResolvedValue({ tenantId: 'store', id: 'i1', customerId: 'c1', type: 'STORE_VISIT',
            content: null, interactedAt: now, createdAt: now, profile: 'PRIVATE_FIELD' });
        await request(server).post('/crm/customers').send({ phone: 'QA', tenantId: 'other' }).expect(400);
        await request(server).post('/crm/customers').send({ birthday: '2026-02-29' }).expect(400);
        const res = await request(server).post('/crm/customers').send({ birthday: '2024-02-29' }).expect(201);
        expect(res.text).not.toContain('PRIVATE_FIELD');
        expect(fixture.create).toHaveBeenCalledExactlyOnceWith({ birthday: '2024-02-29T00:00:00.000Z' });
        await request(server).put('/crm/customers/c1').send({ name: customer.name }).expect(200);
        const added = await request(server).post('/crm/customers/c1/interactions').send({ type: 'STORE_VISIT' }).expect(201);
        expect(added.text).not.toContain('PRIVATE_FIELD');
        expect(fixture.add).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])('returns unchanged CRM analytics with contact permission %s', async canRead => {
        fixture.grants = canRead ? ['read:analytics', 'read:crm'] : ['read:analytics'];
        const summary = { vip: 0, loyal: 1, new: 0, dormant: 0, at_risk: 0 };
        fixture.rfm.mockResolvedValue({ summary, customers: [
            { ...customer, segment: 'loyal', recencyDays: 1, frequency: 2, monetary: 123 },
        ] });
        fixture.churn.mockResolvedValue([{ ...customer, avgIntervalDays: 2, daysSinceLastPurchase: 1,
            riskLevel: 'low', estimatedChurnDate: null }]);
        const a = await request(server).get('/analytics/rfm').expect(200);
        const b = await request(server).get('/analytics/churn-risk').expect(200);
        expect(fixture.rfm).toHaveBeenCalledWith(canRead);
        expect(fixture.churn).toHaveBeenCalledWith(canRead);
        expect(a.body.data.summary).toEqual(summary);
        expect(a.body.data.customers[0]).toMatchObject({ frequency: 2, monetary: 123 });
        expect(b.body.data[0]).toMatchObject({ riskLevel: 'low', purchaseCount: 2 });
        for (const row of [a.body.data.customers[0], b.body.data[0]]) {
            expect(row).toMatchObject({ id: 'c1', name: canRead ? customer.name : null, phone: canRead ? 'QA' : null });
            expect(JSON.stringify(row)).not.toContain('PRIVATE_FIELD');
        }
        await request(server).get('/analytics/rfm?phone=ignored').expect(400);
        await request(server).get('/analytics/heatmap?period=2026-01&period=2026-02').expect(400);
    });

    it('only projects provider configuration and safe sync summaries for matching subjects', async () => {
        fixture.grants = ['read:accounting'];
        fixture.provider.mockResolvedValue({ name: 'mock', configured: true, metadata: 'PRIVATE_FIELD' });
        fixture.status.mockResolvedValue({ total: 1, page: 1, limit: 50, data: [{
            id: 'log', provider: 'mock', entityType: 'expense', entityId: 'e1', status: 'failed',
            createdAt: now, externalId: null, syncedAt: null, errorMessage: 'PRIVATE_FIELD',
        }] });
        const provider = await request(server).get('/accounting/provider').expect(200);
        expect(provider.text).not.toContain('PRIVATE_FIELD');
        expect(provider.headers['x-pharmacy-simulation']).toBe('1');
        expect(provider.headers['access-control-expose-headers']).toBe('x-pharmacy-simulation');
        expect(provider.headers['cache-control']).toBe('private, no-store');
        await request(server).get('/accounting/sync/status?status=synced&status=failed').expect(400);
        expect((await request(server).get('/accounting/sync/status?status=failed').expect(200)).text).not.toContain('PRIVATE_FIELD');
        await request(server).post('/accounting/sync/orders/o1').expect(403);
        fixture.grants = ['manage:accounting'];
        await request(server).post('/accounting/sync/orders/o1').send({ override: true }).expect(400);
        expect(fixture.syncOrder).not.toHaveBeenCalled();
        const log = { id: 'log', provider: 'mock', entityType: 'order', entityId: 'o1', status: 'synced',
            createdAt: now, syncedAt: now, externalId: 'external', errorMessage: null };
        fixture.syncOrder.mockResolvedValueOnce({ log, alreadySynced: true });
        await request(server).post('/accounting/sync/orders/o1').expect(500);
        fixture.syncOrder.mockResolvedValue({ log: { ...log, externalId: 'MOCK-12345678-1234-4123-8123-123456789abc' }, alreadySynced: true });
        await request(server).post('/accounting/sync/orders/o1').expect(200);
        await request(server).post('/accounting/sync/orders/o2').expect(500);
    });

    it.each(['mock', 'xero', 'quickbooks'])('does not advertise an inactive %s as a local simulator', async name => {
        fixture.grants = ['read:accounting'];
        fixture.provider.mockResolvedValue({ name, configured: false });
        const result = await request(server).get('/accounting/provider').expect(200);
        expect(result.body.data).toEqual({ name, configured: false });
        expect(result.headers['x-pharmacy-simulation']).toBeUndefined();
        expect(result.headers['cache-control']).toBe('private, no-store');
    });

    it('requires pro, accounting management and exactly one supported simulation subject', async () => {
        const path = '/accounting/simulations';
        const target = { entityType: 'order', entityId: 'o1' };
        fixture.grants = ['read:accounting'];
        await request(server).post(path).send(target).expect(403);
        fixture.grants = ['manage:accounting'];
        fixture.plan = 'starter';
        await request(server).post(path).send(target).expect(403);
        fixture.plan = 'pro';
        await request(server).post(path).expect(400);
        await request(server).post(path + '?provider=mock').send(target).expect(400);
        for (const body of [
            {}, { entityType: 'order' }, { ...target, entityId: ' ' }, { ...target, entityId: '../invalid' },
            { ...target, entityType: 'future' }, { ...target, provider: 'mock' }, { ...target, tenantId: 'other' },
            { ...target, orderId: 'another' }, { ...target, version: 2 },
        ]) await request(server).post(path).send(body).expect(400);
        expect(fixture.syncOrder).not.toHaveBeenCalled();
        expect(fixture.syncExpense).not.toHaveBeenCalled();
    });

    it.each(['order', 'expense'])('projects the same scoped %s receipt on the simulation and retained routes', async entityType => {
        fixture.grants = ['manage:accounting'];
        const target = { entityType, entityId: 'origin' };
        const log = { ...target, id: 'log', provider: 'mock', status: 'synced', createdAt: now, syncedAt: now,
            externalId: 'MOCK-12345678-1234-4123-8123-123456789abc', errorMessage: null };
        const [service, other] = entityType === 'order'
            ? [fixture.syncOrder, fixture.syncExpense] : [fixture.syncExpense, fixture.syncOrder];
        service.mockResolvedValue({ log: { ...log, detail: 'PRIVATE_FIELD' }, alreadySynced: true });
        const simulated = await request(server).post('/accounting/simulations').send(target).expect(200);
        const retained = await request(server).post('/accounting/sync/' + entityType + 's/origin').expect(200);
        expect(simulated.headers['cache-control']).toBe('private, no-store');
        expect(retained.headers['cache-control']).toBe('private, no-store');
        const wireLog = { ...log, createdAt: log.createdAt.toISOString(), syncedAt: log.syncedAt.toISOString() };
        expect(simulated.body).toEqual({ success: true, data: { log: wireLog, alreadySynced: true } });
        expect(retained.body).toEqual(simulated.body);
        expect(service.mock.calls).toEqual([['origin'], ['origin']]);
        await request(server).post('/accounting/simulations').send({ ...target, entityId: 'different' }).expect(500);
        service.mockResolvedValue({ log: { ...log, provider: 'xero' }, alreadySynced: true });
        await request(server).post('/accounting/simulations').send(target).expect(500);
        expect(other).not.toHaveBeenCalled();
    });

    it('binds synthetic marketing confirmations to the current tenant, operator and recipient', async () => {
        fixture.grants = ['manage:marketing'];
        const body = { segment: 'all', title: 'Fixture title', content: 'Fixture only' };
        const message = { id: 'b1', tenantId: 'store', createdBy: 'operator', title: body.title, content: body.content,
            targetSegment: body.segment, sentCount: 1, status: 'partial', sentAt: now, createdAt: now, trace: 'PRIVATE_FIELD' };
        const page = { total: 1, page: 1, limit: 20, data: [message] };
        fixture.broadcasts.mockResolvedValueOnce(page).mockResolvedValueOnce({
            ...page, data: [{ ...message, tenantId: 'other' }],
        });
        await request(server).get('/line/broadcasts?page=1&page=2').expect(400);
        expect((await request(server).get('/line/broadcasts').expect(200)).text).not.toContain('PRIVATE_FIELD');
        await request(server).get('/line/broadcasts').expect(500);
        fixture.broadcast.mockResolvedValueOnce(message).mockResolvedValueOnce({ ...message, createdBy: 'other' });
        await request(server).post('/line/broadcast').send({ ...body, segment: 'unknown' }).expect(400);
        const sent = await request(server).post('/line/broadcast').send(body).expect(201);
        expect(sent.body.data.status).toBe('partial');
        expect(sent.text).not.toContain('PRIVATE_FIELD');
        await request(server).post('/line/broadcast').send(body).expect(500);
        expect(fixture.broadcast).toHaveBeenCalledTimes(2);
        fixture.push.mockResolvedValue({ customerId: customer.id, sent: true, lineUserId: 'PRIVATE_FIELD' });
        await request(server).post('/line/push/c1').send({ text: 'fixture', lineUserId: 'override' }).expect(400);
        const pushed = await request(server).post('/line/push/c1').send({ text: 'fixture' }).expect(200);
        expect(pushed.body.data).toEqual({ customerId: customer.id, sent: true });
        await request(server).post('/line/push/c2').send({ text: 'fixture' }).expect(500);
        expect(fixture.push).toHaveBeenCalledTimes(2);
    });

    it('keeps the original signed webhook envelope until verification and passes only event types onward', async () => {
        const body = { events: [{ type: 'follow', source: { userId: 'PRIVATE_FIELD' } }], destination: 'PRIVATE_FIELD' };
        fixture.signature.mockReturnValueOnce(false).mockReturnValue(true);
        fixture.events.mockResolvedValue({ processed: 1, provider: 'PRIVATE_FIELD' });
        await request(server).post('/line/webhook').send(body).expect(401);
        await request(server).post('/line/webhook').send({ events: [null] }).expect(400);
        expect(fixture.events).not.toHaveBeenCalled();
        const res = await request(server).post('/line/webhook').set('x-line-signature', 'test').send(body).expect(200);
        expect(fixture.signature).toHaveBeenLastCalledWith(JSON.stringify(body), 'synthetic', 'test');
        expect(fixture.events).toHaveBeenCalledExactlyOnceWith([{ type: 'follow' }]);
        expect(res.body).toEqual({ success: true, data: { processed: 1 } });
    });
});
