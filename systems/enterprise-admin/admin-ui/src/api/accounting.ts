import {
    providerResult, readCustomerWire, readSynced, readSyncStatus, syncExpenseParams, syncOrderParams, syncQuery,
    type AccountingProviderInfo, type AccountingSyncLog, type AccountingSyncResult, type AccountingSyncStatus,
} from '../../../packages/contracts/src/v1/customer';
import {
    readAccountingProviderV1, readAccountingSyncStatusV1, syncAccountingExpenseV1, syncAccountingOrderV1,
} from './contract-client.generated';

export type { AccountingProviderInfo, AccountingSyncLog, AccountingSyncResult, AccountingSyncStatus };

export const accountingApi = {
    getProviderInfo: async (): Promise<AccountingProviderInfo> => {
        return readCustomerWire(providerResult, await readAccountingProviderV1()).data;
    },
    getSyncStatus: async (params?: {
        entityType?: 'order' | 'expense';
        status?: 'pending' | 'synced' | 'failed';
        page?: number;
        limit?: number;
    }): Promise<AccountingSyncStatus> => {
        const query = syncQuery.parse({
            ...params, page: params?.page?.toString(), limit: params?.limit?.toString(),
        });
        return readSyncStatus(await readAccountingSyncStatusV1({ params: query }), query);
    },
    syncOrder: async (orderId: string): Promise<AccountingSyncResult> => {
        syncOrderParams.parse({ orderId });
        return readSynced(await syncAccountingOrderV1({ orderId }, undefined, { _retry: true, timeout: 15000 }), 'order', orderId);
    },
    syncExpense: async (expenseId: string): Promise<AccountingSyncResult> => {
        syncExpenseParams.parse({ expenseId });
        return readSynced(await syncAccountingExpenseV1({ expenseId }, undefined, { _retry: true, timeout: 15000 }), 'expense', expenseId);
    },
};
