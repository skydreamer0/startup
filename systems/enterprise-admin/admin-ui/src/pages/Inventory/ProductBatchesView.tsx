import { useEffect, useRef, useState } from 'react';
import BatchTraceDialog from './BatchTraceDialog';
import './BatchListPage.css';
import './ProductBatchesView.css';
import { isAxiosError } from 'axios';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getProductBatches } from '../../api/productBatches';
import { useAuth } from '../../hooks/authContext';
import { useReaderSession } from '../../hooks/useReaderSession';

function revealFocusedTraceEntry(button: HTMLButtonElement) {
    if (button.disabled || document.activeElement !== button) return;
    const container = button.closest<HTMLElement>('.product-table-scroll');
    if (!container || container.clientWidth <= 0) return;
    const control = button.getBoundingClientRect();
    const frame = container.getBoundingClientRect();
    const left = frame.left + container.clientLeft;
    const right = left + container.clientWidth;
    // Preserve the scoped 3px outline + 3px offset as well as the full control.
    // Only this horizontal container moves; page/vertical position stays put.
    const clearance = 6;
    const delta = control.left - clearance < left ? control.left - clearance - left
        : control.right + clearance > right ? control.right + clearance - right : 0;
    const next = Math.max(0, Math.min(container.scrollWidth - container.clientWidth, container.scrollLeft + delta));
    if (next !== container.scrollLeft) container.scrollTo({ left: next, behavior: 'instant' });
}

type TraceTarget = { id: string; tenantId: string; productId: string; scope: string; open: boolean };

function dismissForRefresh(target: TraceTarget | null) {
    return target?.open ? { ...target, open: false } : target;
}

export default function ProductBatchesView({ productId, onBack }: { productId: string; onBack: () => void }) {
    const { user, loading, hasPermission } = useAuth();
    const { scope } = useReaderSession();
    const allowed = !loading && !!user && hasPermission('read:products');
    const heading = useRef<HTMLHeadingElement>(null);
    const queryClient = useQueryClient();
    const opener = useRef<HTMLButtonElement>(null);
    const [selection, setSelection] = useState<TraceTarget | null>(null);
    const target = allowed && selection?.scope === scope && selection.productId === productId ? selection : null;
    useEffect(() => { setSelection(null); }, [productId, scope, allowed]);
    useEffect(() => { heading.current?.focus(); }, []);
    useEffect(() => queryClient.getQueryCache().subscribe(event => {
        // Query-cache fetch actions are synchronous request-generation events.
        // Observer fetching/success notifications can coalesce; equal bodies may
        // also share identity and dataUpdatedAt can repeat within a millisecond.
        if (event.type === 'updated' && event.action.type === 'fetch'
            && event.query.queryKey[0] === 'product-batches-read'
            && event.query.queryKey[1] === scope && event.query.queryKey[2] === productId) {
            setSelection(dismissForRefresh);
        }
    }), [queryClient, scope, productId]);
    const batches = useQuery({
        queryKey: ['product-batches-read', scope, productId],
        queryFn: ({ signal }) => getProductBatches(productId, signal),
        enabled: allowed,
        retry: false,
        staleTime: 0,
        gcTime: 0,
        placeholderData: () => undefined,
    });
    useEffect(() => {
        if (batches.fetchStatus !== 'idle' || batches.isError) setSelection(dismissForRefresh);
    }, [batches.fetchStatus, batches.isError]);
    const selected = target && batches.isSuccess && batches.fetchStatus === 'idle'
        ? batches.data.find(batch => batch.id === target.id && batch.tenantId === target.tenantId)
        : undefined;
    useEffect(() => {
        // The list is removed while revalidating, so the old dialog opener may no longer exist.
        if (!target || target.open || batches.fetchStatus !== 'idle') return;
        if (document.activeElement === document.body) (opener.current ?? heading.current)?.focus();
        setSelection(null);
    }, [target, batches.fetchStatus]);
    const status = isAxiosError(batches.error) ? batches.error.response?.status : undefined;
    const message = status === 403 ? '權限不足，無法讀取此商品的批次。'
        : status === 404 ? '找不到此商品的批次資料或無法存取。'
            : '無法載入商品批次，請重試。讀取失敗不代表沒有批次。';
    const negativeBatchCount = batches.data?.filter(batch => batch.quantity < 0).length ?? 0;
    return <div className="inventory-product-page product-batches-view">
        <header className="page-header product-header">
            <div className="product-heading">
                <h1 ref={heading} className="page-title" tabIndex={-1}>商品批次</h1>
                <p className="page-subtitle">商品識別：{productId}</p>
            </div>
            <button type="button" className="btn btn-ghost product-batches-button" onClick={onBack}>返回商品清單</button>
        </header>
        <p className="product-batches-notice">唯讀查詢。數量為各批次帳量；已驗收不代表尚未到期或可出庫。</p>
        {loading ? <p role="status">正在確認讀取權限…</p>
            : !allowed ? <p role="alert">權限不足，無法讀取此商品的批次。</p>
                : batches.isPaused ? <p role="alert" className="product-batches-notice"><strong>批次查詢已暫停。</strong> 連線恢復後會重新查詢，請先不要依先前的帳量作業。</p>
                : batches.isPending || batches.isFetching ? <p role="status">正在載入商品批次…</p>
                    : batches.isError ? <div role="alert"><p>{message}</p>
                        <button type="button" className="btn btn-ghost product-batches-button" onClick={() => void batches.refetch()}>重新載入商品批次</button></div>
                        : batches.data.length === 0 ? <p role="status">此商品目前沒有批次資料。</p>
                            : <>
                                <h2>{batches.data[0].product.name}（{batches.data[0].product.sku}）</h2>
                                <p>{batches.data.length} 筆批次（本次載入）</p>
                                {negativeBatchCount > 0 && <p role="alert"><strong>{negativeBatchCount} 個批次帳量為負數，需人工核對。</strong> 此頁保留原始帳量，不修正庫存；不得以假批次補平。</p>}
                                <p id="product-batches-scroll-hint"><span className="batch-wide-hint">欄位較多時可在表格內左右捲動；鍵盤可聚焦表格後使用方向鍵。</span><span className="batch-mobile-hint">每筆批次依序顯示；可使用鍵盤瀏覽與查看追溯。</span></p>
                                <div className="table-container product-table-scroll" role="region" aria-label="商品批次清單" aria-describedby="product-batches-scroll-hint" tabIndex={0}>
                                    <table className="table" role="table"><thead role="rowgroup"><tr role="row">
                                        <th role="columnheader" id="batch-col-number" scope="col">批號</th><th role="columnheader" id="batch-col-expiry" scope="col">到期日（台北）</th><th role="columnheader" id="batch-col-status" scope="col">驗收狀態</th><th role="columnheader" id="batch-col-quantity" scope="col">批次帳量</th><th role="columnheader" id="batch-col-trace" scope="col">唯讀追溯</th>
                                    </tr></thead><tbody role="rowgroup">{batches.data.map(batch => <tr role="row" key={batch.id}>
                                        <td role="cell" headers="batch-col-number"><span className="batch-mobile-label" aria-hidden="true">批號</span><strong>{batch.batchNumber}</strong></td>
                                        <td role="cell" headers="batch-col-expiry"><span className="batch-mobile-label" aria-hidden="true">到期日（台北）</span><span>{new Date(batch.expiryDate).toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' })}</span></td>
                                        <td role="cell" headers="batch-col-status"><span className="batch-mobile-label" aria-hidden="true">驗收狀態</span><span>{batch.status === 'RELEASED' ? '已驗收' : batch.status === 'BLOCKED' ? '封鎖' : '待驗收隔離'}</span></td>
                                        <td role="cell" headers="batch-col-quantity" className="product-batch-quantity"><span className="batch-mobile-label" aria-hidden="true">批次帳量</span><span>{batch.quantity < 0 ? <><strong>{batch.quantity.toLocaleString()}</strong><br /><strong>負數帳量，需核對</strong></> : batch.quantity.toLocaleString()}</span></td>
                                        <td role="cell" headers="batch-col-trace">
                                            <span className="batch-mobile-label" aria-hidden="true">唯讀追溯</span>
                                            <button type="button" className="btn btn-ghost product-batches-button"
                                                ref={batch === selected ? opener : undefined}
                                                aria-label={`查看批次 ${batch.batchNumber} 的來源與售出分攤`}
                                                onFocus={event => revealFocusedTraceEntry(event.currentTarget)}
                                                onClick={() => setSelection({ id: batch.id, tenantId: batch.tenantId, productId, scope, open: true })}>
                                                來源／售出分攤
                                            </button>
                                        </td>
                                    </tr>)}</tbody></table>
                                </div>
                            </>}
        {target?.open && selected && <div className="batch-list-page">
            <BatchTraceDialog key={`${scope}:${productId}:${selected.id}`} batch={selected} openerRef={opener} onClose={() => setSelection(null)} />
        </div>}
    </div>;
}
