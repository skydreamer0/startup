import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { getPostedMargin, type PostedSort } from '../../api/postedMargin';
import { currentAuthGeneration } from '../../api/authSession';
import PostedPageExport from './PostedPageExport';
import ReportReadNotice, { isReportAccessDenied } from '../../components/ReportReadNotice';
import { useGuardedRead } from '../../hooks/useGuardedRead';
import { currentTaipeiReportMonth } from './report-month';
import './PostedMargin.css';

const orderings = [
  ['margin', '毛利'], ['revenue', '銷售淨額'], ['quantity', '售出數量'],
  ['capital', '庫存占用資金'], ['inactive', '整月未售資金'],
] as const;
const observedAt = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', dateStyle: 'medium', timeStyle: 'short' });
function decimal(value: string | null, suffix = '') {
  if (value === null) return '待核對';
  const [integer, fraction] = value.split('.');
  return integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (fraction ? '.' + fraction : '') + suffix;
}

export default function PostedMargin({ period: selection, onPeriod, initialSort }: {
  period: string; onPeriod: (month: string) => void; initialSort: PostedSort;
}) {
  const current = currentTaipeiReportMonth();
  const period = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(selection) && selection <= current ? selection : current;
  const [sort, setSort] = useState(initialSort);
  const [page, setPage] = useState(1);
  const limit = 25;
  const client = useQueryClient();
  const updateButton = useRef<HTMLButtonElement>(null);
  const [exportDenied, setExportDenied] = useState(false);
  const read = useGuardedRead({
    enabled: !exportDenied,
    queryKey: ['reports', 'posted-margin', currentAuthGeneration(), period, sort, page, limit],
    retry: false,
    queryFn: async ({ signal }) => {
      try {
        return await getPostedMargin({ period, sort, page, limit }, signal);
      } catch (failure) {
        // An old page/sort cannot restore a result after permission revocation.
        if (!signal.aborted && isReportAccessDenied(failure)) {
          client.removeQueries({ type: 'inactive', queryKey: ['reports', 'posted-margin'] });
        }
        throw failure;
      }
    },
  });
  const denyExport = (restoreFocus: boolean) => {
    // A download also checks live grants. A denial invalidates every page,
    // including the current one, until a new authorized read succeeds.
    if (restoreFocus) updateButton.current?.focus();
    setExportDenied(true);
    client.removeQueries({ queryKey: ['reports', 'posted-margin'] });
  };
  const { data, isFetching } = read;
  const isError = exportDenied || read.isError;
  const error = exportDenied ? { status: 403 } : read.error;
  const summary = data?.summary;
  const retry = () => {
    if (exportDenied) setExportDenied(false);
    else if (!isFetching) void read.refetch({ cancelRefetch: false });
  };
  const lastPage = Math.max(1, Math.ceil((data?.total ?? 0) / limit));

  return <section className="posted-margin" aria-label="已過帳毛利與庫存">
    <header className="page-header">
      <div>
        <h1 className="page-title">已過帳毛利與庫存</h1>
        <p className="page-subtitle">台北營業月 · 依原單與批次成本試算（金額單位為元）</p>
      </div>
      <div className="reader-toolbar">
        <input className="input-field" type="month" aria-label="核對月份" value={period} min="1000-01" max={current}
          onChange={event => {
            const next = event.target.value;
            if (next && next <= current) { setPage(1); onPeriod(next); }
          }} />
        <select className="input-field" aria-label="商品排序" value={sort} onChange={event => {
          const choice = orderings.find(([value]) => value === event.target.value);
          if (choice) { setPage(1); setSort(choice[0]); }
        }}>
          {orderings.map(([key, name]) => <option key={key} value={key}>{name}由高至低</option>)}
        </select>
        <button ref={updateButton} type="button" className="btn btn-primary" aria-disabled={isFetching} aria-busy={isFetching} onClick={retry}>更新核對</button>
      </div>
    </header>
    <ReportReadNotice label="已過帳毛利" isError={isError} error={error} hasData={!!data} isFetching={isFetching} onRetry={retry} />
    {isFetching && !isError && <p role="status">{data ? '更新中，先保留上次核對結果。' : '正在核對原單、日結與庫存…'}</p>}
    {data && summary && <>
      <p className="posted-margin__source">{data.store.name}（{data.store.code}） · 截至 {observedAt.format(new Date(data.observedAt))}（台北）
        {!data.complete && ' · 當月尚未結束，周轉與整月未售金額暫不計算。'}</p>
      {(!summary.reconciled || summary.missingProducts > 0 || summary.stockMismatches > 0) && <p role="alert" className="posted-margin__attention">
        {summary.pendingUnpaidOrders > 0
          ? `有 ${summary.pendingUnpaidOrders} 筆待處理訂單已出庫，尚無收款紀錄。即使日結相符，毛利仍待核對。請有權限的人員到「訂單」篩選 Pending，核對原單與收款紀錄。`
          : !summary.reconciled && '原單、收付款或日結未能核對一致。'}
        {summary.unresolvedOrders > 0 && `收付款待核對 ${summary.unresolvedOrders} 筆。`}
        {summary.missingProducts > 0 && `${summary.missingProducts} 項商品缺少可確認的成本或金額。`}
        {summary.stockMismatches > 0 && `${summary.stockMismatches} 項庫存數量與流水不符，請到庫存工作台核對。`}
        缺資料不計為零，相關合計暫不顯示。
      </p>}
      {data.total === 0 ? <p role="status">{data.days.length
        ? '此期間有收付款或關帳紀錄，但沒有可列出的商品明細。'
        : '此期間沒有可列出的銷售或庫存紀錄。'}</p> :
        <div className="reader-summary-grid">
          {([['銷售淨額',summary.revenue],['銷貨淨成本',summary.cogs],['毛利試算',summary.margin],
             [data.complete ? '期末庫存占用資金' : '目前庫存占用資金',summary.capital]] as const).map(([label,value]) =>
              <div className="stat-card" key={label}><div className="stat-label">{label}</div>
                <div className="stat-value tabular">{decimal(value)}</div></div>)}
        </div>}
      {(data.total > 0 || data.days.length > 0) && <section className="card" aria-label="收付款與日結">
          <h2>收付款與日結</h2>
          <p>收款 {decimal(summary.paid)} · 本機登記退款 {decimal(summary.paidBack)} · 現金淨額 {decimal(summary.netCash)}</p>
          <p>收款與退款只加總本機已知分錄。實際退現與外部清算請另行核對。</p>
          <p>日結相符 {summary.matchedDays} 天 · 有交易、尚未關帳 {summary.unclosedDays} 天 · 關帳後有差異 {summary.changedDays} 天</p>
          <p>實物退回沖銷 {decimal(summary.returnCost)} · 期初資金 {decimal(summary.openingCapital)}
            {' · '}月周轉 {data.complete ? decimal(summary.turnover,' 次') : '未結月'}
            {' · '}整月未售資金 {data.complete ? decimal(summary.inactiveCapital) : '未結月'}</p>
          {data.days.length > 0 && <details>
            <summary>查看逐日核對（{data.days.length} 天）</summary>
            <p>依台北營業日列出有收付款、待核對或已關帳的日期。關帳後的差異請到日結核對。</p>
            <div className="reader-table-scroll" tabIndex={0} role="region" aria-label="逐日收付款與關帳狀態，可左右捲動">
              <table className="table">
                <thead><tr>{['營業日','收款','本機登記退款','現金淨額','待核對筆數','關帳狀態'].map(label =>
                  <th key={label} scope="col">{label}</th>)}</tr></thead>
                <tbody>{data.days.map(day => <tr key={day.businessDate}>
                  <th scope="row">{day.businessDate}</th><td>{decimal(day.paid)}</td><td>{decimal(day.paidBack)}</td>
                  <td>{decimal(day.netCash)}</td><td>{day.unresolvedOrders}</td>
                  <td>{day.closeStatus === 'UNCLOSED' ? '尚未關帳' : day.closeStatus === 'MATCHED' ? '相符' : '關帳後有差異'}</td>
                </tr>)}</tbody>
              </table>
            </div>
          </details>}
          <details>
            <summary>核對口徑與資料限制</summary>
            <p>銷售按原單折扣分攤後金額，退款按實際登記日扣回。現金淨額只計現金收付，未驗證外部金流。</p>
            <p>試算使用出庫時能確認的收貨成本。只有連回原批次的實物退回才沖銷成本。隔離庫存仍占用資金，不能直接出售。</p>
            <p>月周轉以銷貨淨成本除以期初、期末平均庫存成本。整月未售資金列出有期初存量且全月沒售出商品的期末成本，供人工評估是否補貨。</p>
            <p>售出量只計入能連回商品的明細。當月有舊單缺少商品明細時，售出量為零仍不足以判定整月未售。</p>
            <p>舊單、同批同庫位混合成本或退回來源不明時，相關數值待核對。試算不作正式會計估價或自動補貨依據。</p>
          </details>
        </section>}
      {data.total > 0 && <section className="card">
          <h2>商品明細 · {data.total} 項</h2>
          {!isFetching && !isError && data.items.length > 0 &&
            <PostedPageExport key={data.pageFingerprint + data.observedAt} report={data} onDenied={denyExport} />}
          <p>選取商品可到庫存工作台查看目前的可售量、保留量和效期，再評估是否補貨。</p>
          <div className="reader-table-scroll" tabIndex={0} role="region" aria-label="商品毛利、退款與庫存明細，可左右捲動">
            <table className="table">
              <thead><tr>{['商品 / SKU','售出量','折後收入','退款','出庫成本','退回沖銷','毛利','毛利率','庫存資金','月周轉','整月未售'].map(label =>
                <th key={label} scope="col">{label}</th>)}</tr></thead>
              <tbody>{data.items.map(row => <tr key={row.id}>
                <th scope="row">
                  <Link className="posted-margin__stock" aria-label={`查看 ${row.name} 目前庫存`}
                    to={{ pathname: '/inventory', search: new URLSearchParams({
                      view: 'workbench', q: row.sku.slice(0,100), item: row.id,
                    }).toString() }}>{row.name}<span>{row.sku}</span></Link>
                </th>
                <td>{decimal(row.quantity)}</td><td>{decimal(row.sales)}</td><td>{decimal(row.refunded)}</td>
                <td>{decimal(row.saleCost)}</td><td>{decimal(row.returnCost)}</td>
                <td>{decimal(row.margin)}</td><td>{row.revenue !== null && row.marginPct === null && row.margin !== null
                  ? '不適用' : decimal(row.marginPct,'%')}</td>
                <td>{row.stockMismatch ? '庫存不符' : decimal(row.capital)}</td><td>{data.complete ? decimal(row.turnover) : '未結月'}</td>
                <td>{data.complete ? decimal(row.inactiveCapital) : '未結月'}</td>
              </tr>)}</tbody>
            </table>
          </div>
          {data.items.length === 0 && <p role="status">此頁已無商品，請回上一頁。</p>}
          {(lastPage > 1 || page > 1) && <nav className="reader-toolbar" aria-label="商品明細分頁">
            <button className="btn" type="button" disabled={page <= 1} onClick={() => setPage(Math.min(page - 1, lastPage))}>上一頁</button>
            <span>第 {page} 頁，共 {lastPage} 頁</span>
            <button className="btn" type="button" disabled={page >= lastPage} onClick={() => setPage(page + 1)}>下一頁</button>
          </nav>}
        </section>}
    </>}
  </section>;
}
