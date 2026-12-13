import { beforeEach, expect, it, vi } from 'vitest';
import { CrmService } from '../crm.service';
import { AccountingService } from '../../accounting/accounting.service';
import { LineService } from '../../line/line.service';

const db = vi.hoisted(() => {
    const page = () => ({ findMany: vi.fn(), count: vi.fn() });
    return {
        customer: { ...page(), findUnique: vi.fn(), update: vi.fn() },
        interaction: { create: vi.fn() },
        accountingSyncLog: { ...page(), findFirst: vi.fn() },
        messageBroadcast: page(), order: { findUnique: vi.fn() },
        $transaction: vi.fn((queries: Promise<unknown>[], _options?: { isolationLevel: string }) => Promise.all(queries)),
    };
});
const provider = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/prisma', () => ({ prisma: db }));
vi.mock('../../../lib/tenant.context', () => ({ requireTenantId: () => 'current' }));
vi.mock('../../accounting/provider.factory', () => ({ getProviderForTenant: provider }));
vi.mock('../../../config/env', () => ({ env: {} }));
vi.mock('@line/bot-sdk', () => ({ messagingApi: {} }));

beforeEach(() => {
    vi.clearAllMocks();
    for (const source of [db.customer, db.messageBroadcast, db.accountingSyncLog]) {
        source.findMany.mockResolvedValue([]);
        source.count.mockResolvedValue(0);
    }
});

it('loads each count and ordered page in one snapshot with an explicit field list', async () => {
    await CrmService.getCustomers({ type: 'repeat', hasLine: 'true', page: '3', limit: '20' });
    await LineService.listBroadcasts({ limit: '101' });
    await AccountingService.getSyncStatus({ entityType: 'order', limit: '201' });
    expect(db.$transaction).toHaveBeenCalledTimes(3);
    for (const [, options] of db.$transaction.mock.calls) {
        expect(options).toEqual({ isolationLevel: 'RepeatableRead' });
    }
    const query = db.customer.findMany.mock.calls[0][0];
    expect(query).toMatchObject({
        where: { tenantId: 'current', lineUid: { not: null }, purchaseCount: { gt: 1 } },
        orderBy: [{ lastInteractionDate: 'desc' }, { id: 'asc' }], take: 20, skip: 40,
        select: { id: true, name: true, phone: true, tenantId: true },
    });
    expect(query.select).not.toHaveProperty('lineUserId');
    for (const [source, limit] of [[db.messageBroadcast, 100], [db.accountingSyncLog, 200]] as const) {
        expect(source.count).toHaveBeenCalledWith({ where: source.findMany.mock.calls[0][0].where });
        expect(source.findMany.mock.calls[0][0]).toMatchObject({
            where: { tenantId: 'current' },
            orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: limit,
            select: { id: true, createdAt: true, status: true },
        });
    }
});

it('selects only interactions and tags belonging to the CRM tenant', async () => {
    db.customer.findUnique.mockResolvedValue(null);
    await expect(CrmService.getCustomerById('c')).rejects.toMatchObject({ statusCode: 404 });
    const query = db.customer.findUnique.mock.calls[0][0];
    expect(query.where).toEqual({ id: 'c', tenantId: 'current' });
    expect(query.select.interactions).toMatchObject({
        where: { tenantId: 'current' }, orderBy: [{ interactedAt: 'desc' }, { id: 'asc' }],
    });
    expect(query.select.tags.where).toEqual({ tag: { tenantId: 'current' } });
    expect(query.select).not.toHaveProperty('lineUserId');
});

it('checks customer ownership in the transaction before creating an interaction', async () => {
    const row = { customerId: 'c', tenantId: 'current', type: 'PHONE_CALL', content: 'fixture' };
    db.customer.update.mockResolvedValue({ id: 'c' });
    db.interaction.create.mockResolvedValue(row);
    expect(await CrmService.addInteraction('c', { type: row.type, content: row.content })).toEqual(row);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.customer.update.mock.calls[0][0].where).toEqual({ id: 'c', tenantId: 'current' });
    expect(db.interaction.create.mock.calls[0][0].data).toEqual(row);
});

it('does not form a partial accounting payload for an unavailable parent or foreign relation', async () => {
    db.accountingSyncLog.findFirst.mockResolvedValue(null);
    db.order.findUnique.mockResolvedValue(null);
    await expect(AccountingService.syncOrder('order')).rejects.toMatchObject({ statusCode: 404 });
    expect(db.order.findUnique.mock.calls[0][0].where).toEqual({
        id: 'order', tenantId: 'current', customer: { tenantId: 'current' },
        items: { every: { tenantId: 'current', product: { tenantId: 'current' } } },
    });
    expect(provider).not.toHaveBeenCalled();
});
