import type { Prisma } from '@prisma/client';
import { projectCustomerWire, simulationId, syncResult } from '../../kernel/v1/customer.generated';
import { AppError } from '../../lib/errors';
import { prisma } from '../../lib/prisma';
import { requireTenantId } from '../../lib/tenant.context';
import { requireCapability } from '../../platform/access/capabilities';
import { requireRequestScope, type RequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { assertDatabaseWriteOpen } from '../../platform/recovery/runtime-hold';
import { getProviderForTenant, providerUnavailable } from './provider.factory';
import { MockProvider } from './providers/mock.provider';
import type { AccountingProvider } from './providers/types';

type EntityType = 'order' | 'expense';
const logFields = {
    id: true, provider: true, entityType: true, entityId: true, externalId: true,
    status: true, errorMessage: true, syncedAt: true, createdAt: true,
} satisfies Prisma.AccountingSyncLogSelect;

interface SyncStatusFilters {
    entityType?: EntityType;
    status?: 'pending' | 'synced' | 'failed';
    page?: string;
    limit?: string;
}

type Tx = Prisma.TransactionClient;
const unknown = () => new AppError(503, '會計紀錄尚待核對，請勿重送。', 'ACCOUNTING_OUTCOME_UNKNOWN');
const orderScope = (tenantId: string, id: string) => ({
    id, tenantId, customer: { tenantId },
    items: { every: { tenantId, product: { tenantId } } },
});

function isSimulation(provider: AccountingProvider): provider is MockProvider {
    // A stub's credential flags are not evidence of a configured integration.
    return provider instanceof MockProvider && provider.name === 'mock' && provider.isConfigured() === true;
}

async function requireSimulation(tx: Tx, scope: RequestScope) {
    await assertDatabaseWriteOpen(tx);
    await requireCapability(tx, scope, 'manage:accounting');
    const provider = await getProviderForTenant(scope.tenantId, tx);
    if (!isSimulation(provider)) throw providerUnavailable();
    return provider;
}

async function localReceiptId(provider: MockProvider, entityType: EntityType, entityId: string) {
    // No SDK, transport, business amounts or customer data. The simulator
    // cannot supply HTTP errors, diagnostics or an external confirmation.
    let receipt;
    try {
        receipt = entityType === 'order'
            ? await provider.syncOrder({ orderId: entityId })
            : await provider.syncExpense({ expenseId: entityId });
    } catch {
        throw unknown();
    }
    if (typeof receipt?.externalId !== 'string' || !simulationId.test(receipt.externalId)) throw unknown();
    return receipt.externalId;
}

async function lockSource(tx: Tx, scope: RequestScope, entityType: EntityType, id: string) {
    const { tenantId, storeId } = scope;
    // Runtime has UPDATE on orders/expenses. No tenant setting or grant is
    // locked or edited. Legacy expenses have tenant scope, not a store field.
    const [source] = entityType === 'order'
        ? await tx.$queryRaw<{ id: string }[]>`SELECT id FROM orders
            WHERE tenant_id=${tenantId} AND store_id=${storeId} AND id=${id} FOR UPDATE`
        : await tx.$queryRaw<{ id: string }[]>`SELECT id FROM expenses
            WHERE tenant_id=${tenantId} AND id=${id} FOR UPDATE`;
    if (!source || source.id !== id) throw new AppError(404, '找不到可核對的原單。');
    if (entityType === 'order' && !await tx.order.findUnique({ where: { ...orderScope(tenantId, id), storeId },
        select: { id: true } })) throw new AppError(404, '找不到可核對的原單。');
}

// v1 has no provider account or entity revision. Its only writable result is
// an explicitly local simulation for the original entity. Never treat a log
// from a live adapter as a receipt for a different provider or safe to retry.
async function simulate(entityType: EntityType, entityId: string) {
    const scope = requireRequestScope();
    const { tenantId } = scope;
    try {
        return await withScopedTransaction(scope, async tx => {
            await requireSimulation(tx, scope);
            await lockSource(tx, scope, entityType, entityId);
            const provider = await requireSimulation(tx, scope);
            const previous = await tx.accountingSyncLog.findMany({
                where: { tenantId, entityType, entityId }, select: logFields, take: 2,
                orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
            });
            if (previous.length > 1) throw unknown();
            const alreadySynced = previous.length === 1;
            let log = previous[0];
            if (!alreadySynced) {
                const externalId = await localReceiptId(provider, entityType, entityId);
                log = await tx.accountingSyncLog.create({
                    select: logFields,
                    data: { tenantId, provider: 'mock', entityType, entityId, externalId,
                        status: 'synced', syncedAt: new Date() },
                });
                if (log.externalId !== externalId) throw unknown();
            }

            if (log.entityType !== entityType || log.entityId !== entityId) throw unknown();
            // Reject missing, pending, failed, external and malformed legacy
            // receipts with the same contract as the HTTP and Admin readers.
            const result = { log, alreadySynced };
            projectCustomerWire(syncResult, result);
            await requireSimulation(tx, scope);
            return result;
        }, 'ReadCommitted');
    } catch (error) {
        if (error instanceof AppError) throw error;
        // A failed commit acknowledgement proves neither rollback nor delivery.
        // Do not append a false failure row or include raw provider diagnostics.
        throw unknown();
    }
}

export class AccountingService {
    static async syncOrder(orderId: string) {
        // Preserve the v1 foreign-relation refusal before adapter resolution.
        // Repeat under the source lock. Neither read projects contact details.
        const order = await prisma.order.findUnique({
            where: orderScope(requireTenantId(), orderId), select: { id: true },
        });
        if (!order) throw new AppError(404, 'Order not found');
        return simulate('order', orderId);
    }

    static async syncExpense(expenseId: string) {
        return simulate('expense', expenseId);
    }

    /** List sync logs for the current tenant, with optional filters. */
    static async getSyncStatus(filters: SyncStatusFilters) {
        const tenantId = requireTenantId();

        const page = Math.max(1, parseInt(filters.page || '1'));
        const limit = Math.min(200, Math.max(1, parseInt(filters.limit || '50')));
        const skip = (page - 1) * limit;

        const where: Prisma.AccountingSyncLogWhereInput = { tenantId };
        if (filters.entityType) where.entityType = filters.entityType;
        if (filters.status) where.status = filters.status;

        const [total, data] = await prisma.$transaction([
            prisma.accountingSyncLog.count({ where }),
            prisma.accountingSyncLog.findMany({
                where,
                skip,
                take: limit,
                select: logFields,
                orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
            }),
        ], { isolationLevel: 'RepeatableRead' });

        return { total, page, limit, data };
    }

    static async getProviderInfo() {
        const provider = await getProviderForTenant();
        return { name: provider.name, configured: isSimulation(provider) };
    }
}
