import type { Prisma } from '@prisma/client';
import { AppError } from '../../lib/errors';
import { basePrisma } from '../../lib/prisma';
import { requireTenantId } from '../../lib/tenant.context';
import { MockProvider } from './providers/mock.provider';
import { QuickBooksProvider } from './providers/quickbooks.provider';
import { XeroProvider } from './providers/xero.provider';
import type { AccountingProvider, AccountingProviderName } from './providers/types';

export function providerUnavailable() {
    return new AppError(503, '未啟用會計服務，請核對本店設定。', 'INTEGRATION_NOT_CONFIGURED');
}

// Tenant settings may contain unrelated keys. Only an explicit, exact provider
// name can select an adapter. Never echo a malformed setting or default to mock.
function parseProviderName(settings: string | null): AccountingProviderName {
    if (!settings) throw providerUnavailable();
    let parsed: unknown;
    try {
        parsed = JSON.parse(settings);
    } catch {
        throw providerUnavailable();
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        !Object.prototype.hasOwnProperty.call(parsed, 'accountingProvider')) throw providerUnavailable();
    const name = (parsed as Record<string, unknown>).accountingProvider;
    if (name !== 'mock' && name !== 'quickbooks' && name !== 'xero') throw providerUnavailable();
    return name;
}

// The caller may pass its existing transaction to re-read configuration after
// waiting for the entity lock. An explicit tenant never replaces request scope.
export async function getProviderForTenant(
    tenantId?: string,
    db: Pick<Prisma.TransactionClient, 'tenant'> = basePrisma,
): Promise<AccountingProvider> {
    const current = requireTenantId();
    if (tenantId !== undefined && tenantId !== current) throw new AppError(403, 'Permission denied');
    const tenant = await db.tenant.findUnique({
        where: { id: current },
        select: { settings: true, plan: true },
    });
    if (!tenant) throw providerUnavailable();
    if (tenant.plan !== 'pro') throw new AppError(403, '此功能需要進階方案。', 'PLAN_UPGRADE_REQUIRED');
    switch (parseProviderName(tenant.settings)) {
        case 'mock': return new MockProvider();
        case 'quickbooks': return new QuickBooksProvider();
        case 'xero': return new XeroProvider();
    }
}
