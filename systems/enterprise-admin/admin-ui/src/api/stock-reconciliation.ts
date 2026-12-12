import { reconciliationResponse, type StockReconciliationPage } from '@pharmasaas/contracts/v1/stock-reconciliation';
import { confirmedRead } from './confirmed';
import { getStockReconciliationV1 } from './contract-client.generated';

export type { StockReconciliationPage, StockReconciliationRow } from '@pharmasaas/contracts/v1/stock-reconciliation';

export async function getStockReconciliation(page: number, signal?: AbortSignal, differenceOnly = false): Promise<StockReconciliationPage> {
    const response = confirmedRead(await getStockReconciliationV1({
        params: { page, differenceOnly: differenceOnly || undefined }, signal,
    }), 1);
    const parsed = reconciliationResponse.safeParse(response.data);
    if (!parsed.success || parsed.data.data.page !== page) throw new Error('庫存核對回應格式或頁碼不符，請重試');
    return parsed.data.data;
}
