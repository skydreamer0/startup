import api from './client';
import { inventoryOverviewResponse, type InventoryRisk } from '../../../packages/contracts/src/v2/inventory-overview';
export type { InventoryOverview, InventoryOverviewItem, InventoryRisk } from '../../../packages/contracts/src/v2/inventory-overview';

export interface OverviewQuery { q: string; categoryId: string; risk: InventoryRisk; page: number; limit: number }
export async function getInventoryOverview(params: OverviewQuery, signal: AbortSignal) {
    const response = await api.get<unknown>('/inventory/operations/overview', {
        params: { ...params, q: params.q || undefined, categoryId: params.categoryId || undefined }, signal,
    });
    const envelope = response.data;
    const acceptsV2 = (raw: unknown) => raw !== null && typeof raw === 'object' && !Array.isArray(raw)
        && Reflect.get(raw, 'error') == null
        && ['schemaVersion','version','payloadVersion','resultVersion'].every(field =>
            !Reflect.has(raw, field) || Reflect.get(raw, field) === 2);
    if (response.status !== 200 || !acceptsV2(envelope) || !acceptsV2((envelope as { data?: unknown }).data)) {
        throw new Error('門市庫存回應不完整。');
    }
    const parsed = inventoryOverviewResponse.safeParse(envelope);
    if (!parsed.success || parsed.data.data.page !== params.page || parsed.data.data.limit !== params.limit ||
        parsed.data.data.items.length > params.limit ||
        new Set(parsed.data.data.items.map(item => item.id)).size !== parsed.data.data.items.length) {
        throw new Error('門市庫存回應不完整。');
    }
    return parsed.data.data;
}
