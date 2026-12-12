import './StockReconciliationPage.css';
import type { AxiosError } from 'axios';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { getStockReconciliation } from '../../api/stock-reconciliation';
import { useAuth } from '../../hooks/authContext';
import ReportReadNotice, { isReportAccessDenied } from '../../components/ReportReadNotice';

export default function StockReconciliationPage() {
    const [params, setParams] = useSearchParams();
    const raw = params.get('page') ?? '1';
    const parsed = /^[1-9]\d*$/.test(raw) ? Number(raw) : 1;
    const page = Number.isSafeInteger(parsed) && parsed <= 1_000_000 ? parsed : 1;
    const differenceOnly = params.get('differenceOnly') === 'true';
    const { user, hasPermission } = useAuth();
    const permitted = hasPermission('read:products');
    const query = useQuery({
        queryKey: ['inventory', 'stock-reconciliation', user?.id, page, differenceOnly],
        queryFn: ({ signal }) => getStockReconciliation(page, signal, differenceOnly),
        enabled: permitted,
        retry: false,
    });
    const response = (query.error as AxiosError<{ error?: { code?: string } }> | null)?.response;
    const scopeUnknown = response?.status === 409 && response.data?.error?.code === 'RECONCILIATION_SCOPE_UNKNOWN';
    const data = !scopeUnknown && permitted && !isReportAccessDenied(query.error) ? query.data : undefined;
    const setPage = (next: number, filtered = differenceOnly) => {
        const updated = new URLSearchParams(params);
        updated.set('page', String(next));
        if (filtered) updated.set('differenceOnly', 'true');
        else updated.delete('differenceOnly');
        setParams(updated);
    };
    return <div className="admin-page stock-reconciliation-page">
        <header className="page-header"><div><h1 className="page-title">庫存差異對帳（唯讀）</h1>
            <p>商品總量與全部批次實體量比較，不會修正庫存。</p></div></header>
        <section role="note" className="card" style={{ padding: 16 }}>
            <p>實體量含已放行、隔離、封鎖及過期批次。差異＝商品總量－全部批次實體量。</p>
            <p>到期前已放行量僅計正數批次，未扣除保留量或封存庫位，不能據此承諾出貨。依台北日期，到期當天即不可出庫。過期量與狀態量重疊，不可再相加。</p>
            <p>此對帳表未提供保留量與可承諾量，請到<Link to="/inventory?view=workbench">庫存工作台</Link>核對本店餘額。數量相符不代表歷史完整或實地盤點通過。歷史未能追溯須人工核對，禁止用假批次補平。</p>
        </section>
        {!permitted ? <p role="alert">存取被拒絕，請確認登入與商品讀取權限。</p> : <>
            <label className="stock-reconciliation-filter">
                <input type="checkbox" checked={differenceOnly} onChange={event => setPage(1, event.target.checked)} />
                只顯示數量有差異的商品
            </label>
            {scopeUnknown ? <section aria-label="跨店對帳範圍">
                <p role="alert">UNKNOWN：商品總量與目前可見門店的範圍不同，請逐商品核對本店流水。</p>
                <Link to="/inventory/operations">前往本店商品流水比對</Link>
                <button type="button" disabled={query.isFetching} onClick={() => void query.refetch()}>重新查詢對帳範圍</button>
            </section> : <ReportReadNotice label="庫存對帳" isError={query.isError} error={query.error}
                hasData={data !== undefined} isFetching={query.isFetching} onRetry={() => { void query.refetch({ cancelRefetch: false }); }} />}
            {query.isPending && <p role="status">庫存對帳載入中…</p>}
            {data && <>
                <p role="status">本頁快照時間：{data.observedAt}；共 {data.total} 個商品。跨頁非同一快照。</p>
                <button type="button" className="btn btn-ghost" disabled={query.isFetching} onClick={() => { void query.refetch(); }}>更新本頁對帳</button>
                <div role="region" aria-label="庫存對帳表" tabIndex={0} className="stock-reconciliation-scroll">
                    <table className="table"><thead><tr><th>商品／單位</th><th>商品總量</th><th>批次實體量</th><th>差異</th><th>批次狀態／效期</th><th>追查</th></tr></thead>
                        <tbody>{data.data.map(row => <tr key={row.id}>
                            <td>{row.name}<br />{row.sku}<br />{row.stockUnitLabel ?? '基本庫存單位（未標示）'}</td>
                            <td>{row.stockQuantity}</td><td>{row.physicalBatchQuantity}</td>
                            <td>{row.difference === 0 ? '數量相符' : `需核對：${row.difference}`}</td>
                            <td>已放行 {row.releasedQuantity}／隔離 {row.quarantineQuantity}／封鎖 {row.blockedQuantity}<br />
                                過期 {row.expiredQuantity}／到期前已放行 {row.eligibleReleasedQuantity}<br />保留量／可承諾量：未知</td>
                            <td>{row.batchCount === 0 && <p>沒有批次，歷史未能追溯。</p>}
                                {row.untracedReceiptCount > 0 && <p>{row.untracedReceiptCount} 筆進貨未能追溯批次。</p>}
                                {row.negativeBatchCount > 0 && <p>{row.negativeBatchCount} 個批次為負數，需核對。</p>}
                                <p>歷史完整性：未驗證</p>
                                <Link to={`/inventory?productId=${encodeURIComponent(row.id)}`}>查看 {row.name} 的批次</Link>
                            </td>
                        </tr>)}</tbody></table>
                </div>
                {data.data.length === 0 && <p>{data.total > 0 ? '本頁沒有商品，請返回前頁。'
                    : differenceOnly ? '沒有數量差異的商品。' : '尚無商品資料。'}</p>}
            </>}
            <nav aria-label="庫存對帳分頁">
                <button type="button" className="btn btn-ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>上一頁</button>
                <span>第 {page} 頁</span>
                <button type="button" className="btn btn-ghost" disabled={!data || query.isFetching || query.isError || page * data.limit >= data.total} onClick={() => setPage(page + 1)}>下一頁</button>
            </nav>
        </>}
    </div>;
}
