import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
    addInteractionBody, analyticsPeriod, analyticsTrendResult, bonusGateResult, broadcastBody, broadcastsQuery,
    broadcastResult, churnRiskResult, createCustomerBody, customerDetailResult, customerListResult,
    customerOperations, customerPageQuery, forecastQuery, heatmapResult, lineWebhookBody, noSyncPayload,
    productAbcResult, projectCustomerWire, providerResult, readCustomerWire, readCustomers, readSynced, readSyncStatus,
    reorderForecastResult, rfmResult, supplierRankingResult, syncQuery, trendQuery,
} from '../../../kernel/v1/customer.generated';
import { createCustomerSchema, updateCustomerSchema } from '../crm.schema';

const time = '2026-02-01T08:00:00.000Z';
const customer = {
    id: 'old-customer', tenantId: 'store', name: null, phone: 'WALK_IN', lineUid: null, gender: null, birthday: null,
    purchaseCount: 1, totalSpent: 100, lastInteractionDate: null, lastPurchaseDate: time, createdAt: time, updatedAt: time,
};
const interaction = {
    id: 'i1', tenantId: 'store', customerId: customer.id, type: 'STORE_VISIT', content: null, interactedAt: time, createdAt: time,
};
const log = { id: 'l1', provider: 'mock', entityType: 'order', entityId: 'o1', externalId: 'MOCK-8ad37dba-1a5f-429e-bd2d-860fed97358d',
    errorMessage: null, status: 'synced', syncedAt: time, createdAt: time };
const broadcast = { id: 'b1', tenantId: 'store', createdBy: 'member', title: 'fixture', content: 'QA',
    targetSegment: 'all', sentCount: 1, status: 'sent', createdAt: time, sentAt: time };
const page = (item: unknown, limit = 20) => ({ data: [item], total: 1, page: 1, limit });
const ok = (data: unknown) => ({ status: 200, data: { success: true, data } });
const kpi = { gross_margin_pct: -2.3, cac_twd: 0, aov_twd: 0.1, ccc_days: 22, ltv_twd: -0.01, bonus_gate_pass: false };
const periods = ['2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02'].map(period => ({ ...kpi, period }));
const cells = Array.from({ length: 168 }, (_, i) => ({ weekday: Math.floor(i / 24), hour: i % 24, orderCount: 0, revenue: 0 }));
const crm = { summary: { vip: 0, loyal: 0, new: 1, dormant: 0, at_risk: 0 }, customers: [
    { ...customer, segment: 'new', frequency: 1, monetary: 100, recencyDays: 1 },
] };
const abc = { summary: { star: 0, cash_cow: 0, hidden_gem: 0, underperformer: 0 }, medianRevenue: 0, medianMargin: 0, products: [] };
const bonus = { period: '2026-02', grossMarginPct: -20, grossMarginPass: false, cccDays: 22, cccPass: true,
    gatePass: false, estimatedBonusPool: 0, totalRevenue: 1.25 };

describe('customer operation register', () => {
    const results: Record<string, unknown> = {
        readCrmMetricsV1: { totalCustomers: 1, repeatCustomers: 0, atRiskCustomers: 0, repurchaseRate: 0,
            averageLTV: 100, totalRevenue: 100, churnRate90d: 0 },
        listCustomersV1: page(customer), readCustomerV1: { ...customer, tags: [], interactions: [interaction] },
        createCustomerV1: customer, updateCustomerV1: customer, addCustomerInteractionV1: interaction,
        readAnalyticsKpisV1: { ...kpi, periodStart: time, periodEnd: '2026-02-28T23:59:59.999Z' },
        readAnalyticsTrendsV1: periods, readAnalyticsRfmV1: crm, readChurnRiskV1: [], readProductAbcV1: abc,
        readSupplierRankingV1: [], readReorderForecastV1: [], readSalesHeatmapV1: cells, readBonusGateV1: bonus,
        receiveLineWebhookV1: { processed: 0 }, createLineBroadcastV1: broadcast, listLineBroadcastsV1: page(broadcast),
        pushLineMessageV1: { sent: true, customerId: customer.id }, readAccountingProviderV1: { name: 'mock', configured: true },
        simulateAccountingV1: { log, alreadySynced: false },
        readAccountingSyncStatusV1: page(log, 50), syncAccountingOrderV1: { log, alreadySynced: true },
        syncAccountingExpenseV1: { log: { ...log, entityType: 'expense' }, alreadySynced: false },
    };
    it('covers exactly 24 JSON routes including the separate local simulation without a new public path', () => {
        expect(customerOperations).toHaveLength(24);
        expect(customerOperations.find(op => op.operationId === 'simulateAccountingV1'))
            .toMatchObject({ method: 'post', path: '/accounting/simulations' });
        expect(customerOperations.map(op => op.operationId).sort()).toEqual(Object.keys(results).sort());
        expect(new Set(customerOperations.map(op => op.method + ' ' + op.path)).size).toBe(24);
        expect(customerOperations.filter(op => 'public' in op && op.public).map(op => op.path)).toEqual(['/line/webhook']);
        expect(customerOperations.filter(op => 'code' in op && op.code === 201).map(op => op.operationId))
            .toEqual(['createCustomerV1', 'addCustomerInteractionV1', 'createLineBroadcastV1']);
    });
    for (const op of customerOperations) {
        it(op.operationId + ' accepts untagged v1 JSON and rejects contradictory versions', () => {
            const data = results[op.operationId];
            const response = { success: true, data };
            expect(op.result.safeParse(response).success).toBe(true);
            expect(op.result.safeParse({ ...response, version: 1 }).success).toBe(true);
            for (const field of ['version', 'resultVersion', 'schemaVersion', 'payloadVersion']) {
                expect(op.result.safeParse({ ...response, [field]: 3 }).success).toBe(false);
            }
            expect(op.result.safeParse({ ...response, success: false }).success).toBe(false);
            expect(op.query.safeParse({ version: ['1', '1'] }).success).toBe(false);
            for (const schema of [op.query, op.result, ...('body' in op ? [op.body] : []), ...('params' in op ? [op.params] : [])]) {
                expect(z.toJSONSchema(schema, { io: 'input' }).type).toBe('object');
            }
        });
    }
});

describe('preserved request and response boundaries', () => {
    it('supports the original blank filters and rejects repeated or ambiguous query values', () => {
        expect(customerPageQuery.parse({ type: '', hasLine: '', limit: '20' })).toEqual({ type: '', hasLine: '', limit: '20' });
        for (const value of ['0', '-1', '01', '2x', '2.5', '2\n', '2147483648', ['1','2'], true]) {
            for (const query of [customerPageQuery, broadcastsQuery, syncQuery, forecastQuery]) {
                expect(query.safeParse({ limit: value }).success).toBe(false);
            }
        }
        for (const value of ['2026-13', '2026-02\n', ['2026-02','2026-02']]) {
            expect(analyticsPeriod.safeParse({ period: value }).success).toBe(false);
            expect(trendQuery.safeParse({ to: value }).success).toBe(false);
        }
        expect(syncQuery.safeParse({ status: 'saved' }).success).toBe(false);
        expect(noSyncPayload.safeParse({ tenantId: 'other' }).success).toBe(false);
        expect(noSyncPayload.safeParse(undefined).success).toBe(true);
    });
    it('keeps old birthday spelling and explicit interaction types, not provider IDs or tenant overrides', () => {
        expect(createCustomerSchema.parse({ birthday: '2024-02-29' }).birthday).toBe('2024-02-29T00:00:00.000Z');
        expect(updateCustomerSchema.parse({ birthday: '' }).birthday).toBeUndefined();
        for (const bad of [{ birthday: '2026-02-29' }, { lineUserId: 'hidden' }, { tenantId: 'other' }, { version: 2 }]) {
            expect(createCustomerBody.safeParse(bad).success).toBe(false);
        }
        expect(addInteractionBody.safeParse({ type: 'OTHER' }).success).toBe(false);
        expect(broadcastBody.safeParse({ segment: 'everybody', title: 'x', content: 'x' }).success).toBe(false);
        expect(lineWebhookBody.parse({ events: [{ type: 'follow', source: { userId: 'hidden' } }], destination: 'hidden' }))
            .toEqual({ events: [{ type: 'follow' }] });
    });
    it('preserves legacy selector fields while excluding contact delivery IDs, profiles and unrelated metadata', () => {
        const legacy = { ...customer, lineUserId: 'hidden', password: 'hidden', interactions: [interaction], createdAt: new Date(time) };
        const projected = projectCustomerWire(customerListResult, page(legacy));
        expect(projected.data.data).toEqual([customer]);
        expect(readCustomers(ok(page(customer)), { type: 'new', hasLine: 'false' }).data).toEqual([customer]);
        expect(() => readCustomers(ok(page(customer)), { page: '2' })).toThrow();
        expect(() => readCustomers(ok({ ...page(customer), total: 2,
            data: [{ ...customer, id: 'other', lastInteractionDate: time }, customer] }), {})).toThrow();
        expect(() => readCustomers({ status: 200, data: { ...ok(page(customer)).data, error: { code: 'UNKNOWN' } } }, {})).toThrow();
        expect(() => readCustomers(ok(page(customer)), { hasLine: 'true' })).toThrow();
        expect(() => readCustomers(ok(page({ ...customer, payloadVersion: 2 })), {})).toThrow();
        expect(() => readCustomers(ok({ ...page(customer), total: 2 }), {})).toThrow();
        expect(() => readCustomers(ok({ ...page(customer), total: 2, data: [customer, customer] }), {})).toThrow();
        expect(() => readCustomers(ok({ ...page(customer), total: 2,
            data: [customer, { ...customer, id: 'c2', tenantId: 'foreign' }] }), {})).toThrow();
    });
    it('requires interactions and tags from the selected customer and tenant', () => {
        const tag = { customerId: customer.id, tagId: 't', tag: { id: 't', tenantId: customer.tenantId, name: 'QA', color: null, createdAt: time } };
        const detail = { ...customer, interactions: [interaction], tags: [tag] };
        expect(readCustomerWire(customerDetailResult, ok(detail)).data).toEqual(detail);
        for (const patch of [
            { tags: [{ ...tag, tagId: 'other' }] }, { tags: [{ ...tag, tag: { ...tag.tag, tenantId: 'foreign' } }] },
            { interactions: [{ ...interaction, customerId: 'other' }] }, { interactions: [{ ...interaction, tenantId: 'foreign' }] },
        ]) expect(() => readCustomerWire(customerDetailResult, ok({ ...detail, ...patch }))).toThrow();
    });
    it('does not reinterpret money, missing time cells, inconsistent summaries or unknown ranking states', () => {
        expect(() => readCustomerWire(analyticsTrendResult, ok([...periods].reverse()))).toThrow();
        expect(() => readCustomerWire(heatmapResult, ok(cells.slice(1)))).toThrow();
        expect(() => readCustomerWire(heatmapResult, ok([...cells.slice(0, -1), cells[0]]))).toThrow();
        expect(() => readCustomerWire(heatmapResult, ok([{ ...cells[0], revenue: '0' }, ...cells.slice(1)]))).toThrow();
        expect(() => readCustomerWire(rfmResult, ok({ ...crm, customers: [] }))).toThrow();
        expect(() => readCustomerWire(rfmResult, ok({ ...crm, summary: { ...crm.summary, version: 3 } }))).toThrow();
        expect(() => readCustomerWire(productAbcResult, ok({ ...abc, summary: { ...abc.summary, star: 1 } }))).toThrow();
        expect(() => readCustomerWire(bonusGateResult, ok({ ...bonus, gatePass: true }))).toThrow();
        expect(() => readCustomerWire(bonusGateResult, ok({
            ...bonus, grossMarginPct: 20, cccDays: 90, grossMarginPass: true, cccPass: true, gatePass: true,
        }))).toThrow();
        expect(() => readCustomerWire(bonusGateResult, ok({ ...bonus, estimatedBonusPool: 100 }))).toThrow();
        const edge = { ...bonus, grossMarginPct: 30, cccDays: 30, grossMarginPass: true, gatePass: true };
        expect(readCustomerWire(bonusGateResult, ok(edge)).data).toEqual(edge);
        expect(() => readCustomerWire(analyticsTrendResult, ok(periods.map((row, i) =>
            i ? row : { ...row, bonus_gate_pass: true })))).toThrow();
        const supplier = { id: 's', name: 's', totalRevenue: 11, avgMarginPct: -1, deliveryReliability: null,
            defectRate: null, compositeScore: 1, productCount: 1, revenueShare: 100 };
        expect(() => readCustomerWire(supplierRankingResult, ok([supplier, { ...supplier, id: 's2', compositeScore: 3 }]))).toThrow();
        const forecast = { productId: 'p', name: 'p', sku: 'sku', stockQuantity: 1, safetyStock: 2, dailySalesVelocity: 0,
            estimatedDaysUntilStockout: null, urgency: 'THIS_WEEK' };
        expect(readCustomerWire(reorderForecastResult, ok([forecast])).data).toEqual([forecast]);
        expect(() => readCustomerWire(reorderForecastResult, ok([{ ...forecast, urgency: 'BUY' }]))).toThrow();
        const risk = { id: 'c', name: null, phone: null, avgIntervalDays: 5, daysSinceLastPurchase: 9,
            riskLevel: 'high', estimatedChurnDate: null, purchaseCount: 2 };
        expect(() => readCustomerWire(churnRiskResult, ok([{ ...risk, riskLevel: 'unknown' }]))).toThrow();
    });
    it('binds the sync to the original entity and strips raw diagnostics even from an old server', () => {
        const success = ok({ log, alreadySynced: true });
        expect(readSynced(success, 'order', 'o1').alreadySynced).toBe(true);
        expect(() => readSynced(success, 'order', 'o2')).toThrow();
        expect(() => readSynced(success, 'expense', 'o1')).toThrow();
        expect(() => readSynced({ ...success, status: 202 }, 'order', 'o1')).toThrow();
        for (const prior of [{ ...log, provider: 'xero' }, { ...log, externalId: 'older' }, { ...log, externalId: 'MOCK-unknown' }]) {
            expect(() => readSynced(ok({ log: prior, alreadySynced: true }), 'order', 'o1')).toThrow();
            expect(readSyncStatus(ok(page(prior, 50)), {}).data[0].externalId).toBe(prior.externalId);
        }
        expect(() => readCustomerWire(providerResult, ok({ name: 'xero', configured: true }))).toThrow();
        expect(readCustomerWire(providerResult, ok({ name: 'xero', configured: false })).data.configured).toBe(false);
        const failure = { ...log, status: 'failed', externalId: null, syncedAt: null, errorMessage: 'hidden', token: 'hidden' };
        expect(() => readSynced(ok({ log: failure, alreadySynced: false }), 'order', 'o1')).toThrow();
        const history = readSyncStatus(ok(page(failure, 50)), { status: 'failed' });
        expect(JSON.stringify(history)).not.toContain('hidden');
        expect(() => readSyncStatus(ok(page(failure, 50)), { entityType: 'expense' })).toThrow();
        expect(() => readSyncStatus(ok(page({ ...failure, status: 'later' }, 50)), {})).toThrow();
        expect(() => readCustomerWire(providerResult, ok({ name: 'unknown', configured: true }))).toThrow();
        expect(() => readCustomerWire(broadcastResult, ok({ ...broadcast, status: 'processing' }))).toThrow();
        expect(() => readCustomerWire(broadcastResult, ok({ ...broadcast, status: 'pending' }))).toThrow();
    });
});
