import { reconciliationResponse, type StockReconciliationPage } from '@pharmasaas/contracts/v1/stock-reconciliation';
import api from './client';

export type { StockReconciliationPage, StockReconciliationRow } from '@pharmasaas/contracts/v1/stock-reconciliation';

export async function getStockReconciliation(page: number, signal?: AbortSignal, differenceOnly = false): Promise<StockReconciliationPage> {
    const response = await api.get<unknown>(
        '/inventory/stock-reconciliation', { params: { page, differenceOnly: differenceOnly || undefined }, signal });
    const parsed = reconciliationResponse.safeParse(response.data);
    if (!parsed.success || parsed.data.data.page !== page) throw new Error('庫存核對回應格式或頁碼不符，請重試');
    return parsed.data.data;
}
