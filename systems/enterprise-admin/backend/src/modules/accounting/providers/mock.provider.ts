import { randomUUID } from 'crypto';
import type {
    AccountingProvider,
    OrderSyncPayload,
    ExpenseSyncPayload,
} from './types';

/**
 * Explicit local simulation only. It requires no contact, line price, payment
 * or expense details and cannot produce a provider confirmation.
 */
export class MockProvider implements AccountingProvider {
    readonly name = 'mock' as const;

    isConfigured(): boolean {
        return true;
    }

    async syncOrder(_payload: Pick<OrderSyncPayload, 'orderId'> | OrderSyncPayload): Promise<{ externalId: string }> {
        return { externalId: `MOCK-${randomUUID()}` };
    }

    async syncExpense(_payload: Pick<ExpenseSyncPayload, 'expenseId'> | ExpenseSyncPayload): Promise<{ externalId: string }> {
        return { externalId: `MOCK-${randomUUID()}` };
    }
}
