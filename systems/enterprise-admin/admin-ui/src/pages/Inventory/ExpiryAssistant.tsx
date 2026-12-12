import type { InventoryOverviewItem } from '../../api/inventoryOverview';
import { quantity } from './InventoryWorkbenchDetails';

type ExpiryItem = Pick<InventoryOverviewItem,
    'id' | 'name' | 'sku' | 'expiredQuantity' | 'nearExpiryQuantity' | 'nextExpiryDate' | 'stockUnitLabel'>;
type Props = {
    page: number;
    limit: number;
    items: ExpiryItem[];
    counts: { expired: number; nearExpiry: number };
    select: (id: string, opener: HTMLButtonElement) => void;
    filter: (status: 'expired' | 'near-expiry') => void;
};

function positive(n: number | null): n is number { return n !== null && n > 0; }

// Use the server's Taipei risk bands verbatim. Include all dispositions, never
// add these overlaps or infer availability, and never change the host row order.
export function ExpiryAssistant({ page, limit, items, counts, select, filter }: Props) {
    const expired = items.filter(row => positive(row.expiredQuantity));
    const upcoming = items.filter(row => !positive(row.expiredQuantity) && positive(row.nearExpiryQuantity))
        .sort((a, b) => {
            if (!a.nextExpiryDate || !b.nextExpiryDate) return Number(!a.nextExpiryDate) - Number(!b.nextExpiryDate);
            return a.nextExpiryDate.localeCompare(b.nextExpiryDate);
        });
    const priority = [...expired, ...upcoming];
    const unknown = items.filter(row => row.expiredQuantity === null || row.nearExpiryQuantity === null).length;

    return <>
        <p role="status">目前篩選第 {page} 頁。
            {priority.length > 0 ? <>已確認 {priority.length} 項有到期或近效期庫存。</> :
                (unknown ? '效期資料不完整。' : '本頁沒有到期或近效期庫存。')}
            {priority.length > limit && <>先列 {limit} 項。</>}
            {unknown > 0 && <strong> 有 {unknown} 項效期數量未確認，請查明細。</strong>}</p>
        {priority.length > 0 && <>
            <p>今日到期或已過期的批次不可出庫。數量含隔離、封鎖及保留品，請逐批核對。</p>
            <ol>{priority.slice(0, limit).map((row, index) => <li key={row.id}>
                <button type="button" onClick={event => select(row.id, event.currentTarget)}>
                    <span aria-hidden="true">{index + 1}. </span>
                    <strong>{row.name}</strong> <span>{row.sku}</span>
                </button>
                <div>
                    {positive(row.expiredQuantity) && <strong>今日到期或已過期 {quantity(row.expiredQuantity, row.stockUnitLabel)}</strong>}
                    {positive(row.nearExpiryQuantity) && <span>30 天內到期 {quantity(row.nearExpiryQuantity, row.stockUnitLabel)} · 最近 {row.nextExpiryDate ?? '日期待確認'}</span>}
                </div>
            </li>)}</ol>
        </>}
        <div className="iw-expiry-actions">
            <span>依目前搜尋與分類，跨頁查看</span>
            <button type="button" onClick={() => filter('expired')}>今日到期或已過期（{counts.expired} 項）</button>
            <button type="button" onClick={() => filter('near-expiry')}>30 天內到期（{counts.nearExpiry} 項）</button>
        </div>
    </>;
}
