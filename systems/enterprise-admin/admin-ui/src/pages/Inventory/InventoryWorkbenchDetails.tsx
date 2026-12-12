import { Link } from 'react-router-dom';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import type { InventoryOverviewItem as Item } from '../../api/inventoryOverview';

const reasons: Record<string,string> = {
    COVERAGE_UNPROVEN: '門市庫存紀錄涵蓋範圍未確認', LOT_BALANCE_MISMATCH: '批次與帳量不符',
    LEDGER_MISMATCH: '庫存流水與餘額不符', NEGATIVE_QUANTITY: '帳量為負數',
    QUANTITY_RANGE_UNKNOWN: '數量超出可精確顯示範圍',
    INVALID_RESERVATION: '保留量異常', LOCATION_UNKNOWN: '庫位未確認', UNIT_UNKNOWN: '單位待確認',
    SAFETY_SCOPE_UNKNOWN: '本店補貨門檻未確認', POS_LIMIT_UNVERIFIED: '銷售限制待核對',
    RESERVED: '有保留量', BLOCKED: '有封鎖庫存', QUARANTINED: '有隔離庫存',
    EXPIRY_DAY_OR_PAST: '有今日到期或已過期庫存', NEAR_EXPIRY: '有 30 天內到期庫存',
};
export const quality = { confirmed: '已確認', incomplete: '資料未完整', mismatch: '帳差待核對' };
export function quantity(n:number|null, unit:string|null) {
    return n === null ? '未確認' : n.toLocaleString('zh-TW') + (unit ? ' ' + unit : '（單位待確認）');
}
export function statusText(row: Item) {
    if (row.dataQuality !== 'confirmed') return quality[row.dataQuality];
    if (row.sellableStockoutState === 'zero') return '可售缺貨';
    if (row.sellableStockoutState === 'unknown') return '可售量待確認';
    return '可售有貨';
}
export function reasonText(code:string) { return reasons[code] ?? '其他原因待核對'; }
export function InventoryDetails({ row, close, batches, children }: { row:Item; close:()=>void; batches:()=>void; children?:ReactNode }) {
    const heading = useRef<HTMLHeadingElement>(null);
    useLayoutEffect(() => { heading.current?.focus(); }, [row.id]);
    const fields = [
        ['帳面', row.bookQuantity], ['可售', row.sellableQuantity], ['隔離', row.quarantineQuantity],
        ['封鎖', row.blockedQuantity], ['保留', row.reservedQuantity], ['到期當天及已過期', row.expiredQuantity],
        ['30 天內到期', row.nearExpiryQuantity], ['本店安全庫存門檻', row.safetyStock],
    ] as const;
    return <aside className="iw-detail" aria-labelledby="iw-detail-title" onKeyDown={e=>{if(e.key==='Escape') {e.preventDefault();close();}}}>
        <header><div><small>商品明細 · {row.sku}</small><h2 id="iw-detail-title" ref={heading} tabIndex={-1}>{row.name}</h2></div>
            <button type="button" onClick={close} aria-label="關閉商品明細">關閉</button></header>
        <p>{row.categoryName ?? '分類未確認'} · {row.strength ?? '規格未確認'}</p>
        {children}
        <dl>{fields.map(([label,n])=><div key={label}><dt>{label}</dt><dd>{quantity(n,row.stockUnitLabel)}</dd></div>)}
            <div><dt>最近未來效期（台北）</dt><dd>{row.nextExpiryDate ?? '未確認'}</dd></div></dl>
        {row.dataQuality==='mismatch' && row.sourceObservations && <div><h3>帳差來源（非可售量）</h3>
            <dl><div><dt>庫位餘額原值</dt><dd>{row.sourceObservations.storedBalanceQuantity ?? '無紀錄'}</dd></div>
            <div><dt>批次帳量原值</dt><dd>{row.sourceObservations.physicalBatchProjection ?? '無紀錄'}</dd></div></dl></div>}
        <h3>庫位</h3><p>{row.locations.length ? row.locations.map(l=>l.code+' '+l.name).join('、') : '沒有可顯示的庫位'}
            {row.locationCount > row.locations.length && '（僅顯示 '+row.locations.length+' 個，共 '+row.locationCount+' 個）'}</p>
        <h3>數量與狀態說明</h3><p>{quality[row.dataQuality]} · {statusText(row)}</p>
        {row.reasonCodes.length>0 && <ul>{row.reasonCodes.map(c=><li key={c}>{reasonText(c)}</li>)}</ul>}
        <p>效期與保留、隔離狀態可能重疊，不能把各欄直接加總。實際可售量以結帳時再核對為準。</p>
        <button type="button" onClick={batches}>查看批次與追溯</button>{' '}
        <Link to={'/inventory?search='+encodeURIComponent(row.sku)}>前往商品主檔</Link>
    </aside>;
}
