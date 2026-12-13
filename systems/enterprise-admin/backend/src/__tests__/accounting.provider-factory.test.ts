import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { simulationId } from '../kernel/v1/customer.generated';
import { getProviderForTenant } from '../modules/accounting/provider.factory';
import { AccountingService } from '../modules/accounting/accounting.service';
import { MockProvider } from '../modules/accounting/providers/mock.provider';
import { QuickBooksProvider } from '../modules/accounting/providers/quickbooks.provider';
import { XeroProvider } from '../modules/accounting/providers/xero.provider';
import { TEST_TENANT_ID, withTenantContext } from './helpers/tenant-context';

const find = vi.hoisted(() => vi.fn());
vi.mock('../lib/prisma', () => ({ basePrisma: { tenant: { findUnique: find } }, prisma: {} }));

const unavailable = { statusCode: 503, errorCode: 'INTEGRATION_NOT_CONFIGURED' };
const resolve = (id?: string) => withTenantContext(() => getProviderForTenant(id));

describe('tenant accounting provider selection', () => {
    beforeEach(() => { find.mockReset(); });
    afterEach(() => { vi.restoreAllMocks(); });

    it.each([
        null, '', '  ', '{not valid json', '{}', 'null', '[]', '"mock"',
        '{"accountingProvider":"sage"}', '{"accountingProvider":"MOCK"}', '{"accountingProvider":" mock "}',
        '{"accountingProvider":null}', '{"accountingProvider":false}', '{"accountingProvider":["mock"]}',
        '{"accountingProvider":{"name":"mock"}}', '{"unrelated":{"accountingProvider":"mock"}}',
    ])('never silently selects a demo adapter for invalid settings (%s)', async settings => {
        find.mockResolvedValue({ settings, plan: 'pro' });
        await expect(resolve()).rejects.toMatchObject(unavailable);
        await expect(withTenantContext(() => AccountingService.getProviderInfo())).rejects.toMatchObject(unavailable);
    });

    it('rejects a missing tenant and honors the current pro plan', async () => {
        find.mockResolvedValueOnce(null);
        await expect(resolve()).rejects.toMatchObject(unavailable);
        find.mockResolvedValueOnce({ settings: '{"accountingProvider":"mock"}', plan: 'starter' });
        await expect(resolve()).rejects.toMatchObject({ statusCode: 403, errorCode: 'PLAN_UPGRADE_REQUIRED' });
    });

    it('cannot choose an unrelated tenant or replace a missing request scope', async () => {
        await expect(resolve('tenant-2')).rejects.toMatchObject({ statusCode: 403 });
        await expect(getProviderForTenant(TEST_TENANT_ID)).rejects.toThrow();
        expect(find).not.toHaveBeenCalled();
    });

    it('preserves explicit local demo selection without returning tenant settings', async () => {
        find.mockResolvedValue({ settings: '{"other":"unrelated","accountingProvider":"mock"}', plan: 'pro' });
        const provider = await resolve(TEST_TENANT_ID);
        expect(provider).toBeInstanceOf(MockProvider);
        if (!(provider instanceof MockProvider)) throw new Error('local simulator required');
        expect((await provider.syncOrder({ orderId: 'o1' })).externalId).toMatch(simulationId);
        expect((await provider.syncExpense({ expenseId: 'e1' })).externalId).toMatch(simulationId);
        expect(find).toHaveBeenCalledWith({ where: { id: TEST_TENANT_ID }, select: { settings: true, plan: true } });
        expect(await withTenantContext(() => AccountingService.getProviderInfo())).toEqual({ name: 'mock', configured: true });
    });

    it.each([['quickbooks', QuickBooksProvider], ['xero', XeroProvider]] as const)(
        'identifies the inactive %s stub without consulting its environment', async (name, Adapter) => {
            const configured = vi.spyOn(Adapter.prototype, 'isConfigured').mockImplementation(() => {
                throw new Error('disabled external adapter must not be consulted');
            });
            find.mockResolvedValue({ settings: JSON.stringify({ accountingProvider: name }), plan: 'pro' });
            const provider = await resolve();
            expect(provider).toBeInstanceOf(Adapter);
            expect(provider.name).toBe(name);
            expect(await withTenantContext(() => AccountingService.getProviderInfo())).toEqual({ name, configured: false });
            expect(configured).not.toHaveBeenCalled();
        });
});
