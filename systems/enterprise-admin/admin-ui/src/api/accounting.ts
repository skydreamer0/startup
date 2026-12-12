import {
    providerResult, readCustomerWire, readSynced, readSyncStatus, simulationHandshake, simulationRequest, syncQuery,
    type AccountingProviderInfo as WireProviderInfo, type AccountingSyncLog, type AccountingSyncResult, type AccountingSyncStatus,
} from '../../../packages/contracts/src/v1/customer';
import {
    readAccountingProviderV1, readAccountingSyncStatusV1, simulateAccountingV1,
} from './contract-client.generated';
import { once } from './confirmed';

export type { AccountingSyncLog, AccountingSyncResult, AccountingSyncStatus };
export type AccountingProviderInfo = WireProviderInfo & { simulationVerified: boolean };

function verifiedSimulation(headers: unknown) {
    if (!headers || typeof headers !== 'object') return false;
    const fields = Object.entries(headers).filter(([key]) => key.toLowerCase() === simulationHandshake.header);
    return fields.length === 1 && fields[0][1] === simulationHandshake.version;
}

async function simulate(entityType: 'order' | 'expense', entityId: string): Promise<AccountingSyncResult> {
    const body = simulationRequest.parse({ entityType, entityId });
    // An older provider endpoint can report a default mock. Only this path
    // means local simulation. Never retry a rejected call on the old writer.
    return readSynced(await simulateAccountingV1(body, once), entityType, entityId);
}

export const accountingApi = {
    getProviderInfo: async (): Promise<AccountingProviderInfo> => {
        const response = await readAccountingProviderV1({ headers: { 'Cache-Control': 'no-store' } });
        const data = readCustomerWire(providerResult, response).data;
        const simulationVerified = data.name === 'mock' && data.configured && verifiedSimulation(response.headers);
        return { ...data, simulationVerified };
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
    syncOrder: (orderId: string) => simulate('order', orderId),
    syncExpense: (expenseId: string) => simulate('expense', expenseId),
};
