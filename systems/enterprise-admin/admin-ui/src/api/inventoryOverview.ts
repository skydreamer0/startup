import { confirmedRead } from './confirmed';
import { readInventoryOverviewV2 } from './contract-client.generated';
import { readInventoryOverview, type InventoryRisk } from '../../../packages/contracts/src/v2/inventory-overview';
export type { InventoryOverview, InventoryOverviewItem, InventoryRisk } from '../../../packages/contracts/src/v2/inventory-overview';

export interface OverviewQuery { q: string; categoryId: string; risk: InventoryRisk; page: number; limit: number }
export async function getInventoryOverview(params: OverviewQuery, signal: AbortSignal) {
    const response = confirmedRead(await readInventoryOverviewV2({
        params: { ...params, q: params.q || undefined, categoryId: params.categoryId || undefined }, signal,
    }), 2);
    return readInventoryOverview(response.data, { page: params.page, limit: params.limit });
}
