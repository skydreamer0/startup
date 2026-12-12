import { catalogResponses, importNumber, changeBatchStatusSchema, correctBatchExpirySchema, correctBatchCostSchema,
    createProductBatchSchema, readBatchChange, readBatchList, readCatalog } from '../../../packages/contracts/src/v1/catalog';
import { confirmed, once } from './confirmed';
import { listBatchesV1, receiveBatchV1, readBatchChangesV1, deleteEmptyBatchV1,
    changeBatchDispositionV1, correctBatchExpiryV1, correctBatchCostV1 } from './contract-client.generated';

export interface ProductBatch {
    id: string;
    productId: string;
    tenantId: string;
    batchNumber: string;
    expiryDate: string;
    quantity: number;
    status: 'RELEASED' | 'QUARANTINE' | 'BLOCKED';
    /** Prisma Decimal serialises as string in JSON — use Number() before arithmetic. */
    costPrice?: number | string;
    receivedAt: string;
    product?: {
        name: string;
        sku: string;
    };
}

export interface BatchChangeRecord {
    id: string;
    tenantId: string;
    batchId: string;
    actorId: string;
    operation: 'STATUS' | 'EXPIRY' | 'COST' | 'INITIAL_RELEASE';
    before: { status: ProductBatch['status']; expiryDate: string; costPrice?: string } | { exists: false };
    after: { status: ProductBatch['status']; expiryDate: string; costPrice?: string };
    reason?: string;
    createdAt: string;
}

export interface DailySettlement {
    id: string;
    shiftId: string;
    date: string;
    /** Prisma Decimal serialises as string in JSON — use Number() before arithmetic. */
    totalSales: number | string;
    totalOrders: number;
    /** Prisma Decimal serialises as string in JSON — use Number() before arithmetic. */
    cashAmount: number | string;
    /** Prisma Decimal serialises as string in JSON — use Number() before arithmetic. */
    cardAmount: number | string;
    /** Prisma Decimal serialises as string in JSON — use Number() before arithmetic. */
    linePayAmount: number | string;
    /** Prisma Decimal serialises as string in JSON — use Number() before arithmetic. */
    otherAmount: number | string;
    confirmedAt: string | null;
    notes?: string | null;
    shift?: {
        id: string;
        staff?: {
            fullName: string;
        };
    };
}

export const batchesApi = {
    getAll: async (filters: { productId?: string; expiringSoon?: boolean } = {}, permissions: readonly string[] = []) => {
        const params: Record<string, string> = {};
        if (filters.productId) params.productId = filters.productId;
        if (filters.expiringSoon) params.expiringSoon = 'true';
        const { data } = confirmed(await listBatchesV1({ params }));
        return readBatchList(data, filters.productId, permissions);
    },

    create: async (payload: {
        productId: string;
        batchNumber: string;
        expiryDate: string;
        quantity: number;
        costPrice: number;
        status?: ProductBatch['status'];
        reason?: string;
    }) => {
        const parsed = createProductBatchSchema.body.parse(payload);
        const { data } = confirmed(await receiveBatchV1(parsed, once), 201);
        const receipt = readCatalog(catalogResponses.batch, data);
        if (receipt.data.productId !== parsed.productId || receipt.data.batchNumber !== parsed.batchNumber
            || receipt.data.quantity !== parsed.quantity || receipt.data.status !== (parsed.status ?? 'QUARANTINE')
            || receipt.data.expiryDate !== new Date(parsed.expiryDate).toISOString() || importNumber(receipt.data.costPrice) !== parsed.costPrice) {
            throw new Error('未能核對進貨結果');
        }
        return receipt;
    },

    changeStatus: async (id: string, payload: { status: ProductBatch['status']; reason: string }) => {
        const { data } = confirmed(await changeBatchDispositionV1({ id }, changeBatchStatusSchema.body.parse(payload), once));
        const receipt = readCatalog(catalogResponses.batch, data);
        if (receipt.data.id !== id || receipt.data.status !== payload.status) throw new Error('未能核對更正批次');
        return receipt;
    },
    correctExpiry: async (id: string, payload: { expiryDate: string; reason: string }) => {
        const { data } = confirmed(await correctBatchExpiryV1({ id }, correctBatchExpirySchema.body.parse(payload), once));
        const receipt = readCatalog(catalogResponses.batch, data);
        if (receipt.data.id !== id || receipt.data.expiryDate !== new Date(payload.expiryDate).toISOString()) throw new Error('未能核對更正批次');
        return receipt;
    },
    correctCost: async (id: string, payload: { costPrice: number; reason: string }) => {
        const { data } = confirmed(await correctBatchCostV1({ id }, correctBatchCostSchema.body.parse(payload), once));
        const receipt = readCatalog(catalogResponses.batch, data);
        if (receipt.data.id !== id || importNumber(receipt.data.costPrice) !== payload.costPrice) throw new Error('未能核對更正批次');
        return receipt;
    },
    history: async (id: string, cursor?: string, permissions: readonly string[] = []): Promise<{ items: BatchChangeRecord[]; nextCursor: string | null }> => {
        const { data } = confirmed(await readBatchChangesV1({ id }, { params: cursor ? { cursor } : {} }));
        return readBatchChange(data, id, cursor, permissions);
    },

    delete: async (id: string) => {
        const { data } = confirmed(await deleteEmptyBatchV1({ id }, once));
        return readCatalog(catalogResponses.deleted, data);
    },
};

export { settlementsApi } from './settlements';
