import '../CoolPilot.css';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { storeDayLedger } from '../../../../packages/contracts/src/v2/store-day';
import api from '../../api/client';
import ReportReadNotice, { isReportAccessDenied } from '../../components/ReportReadNotice';
import CloseCorrections from './CloseCorrections';
import { useAuth } from '../../hooks/authContext';
import './StoreDayPanel.css';

const labels = { PAYMENT: '收款', REFUND: '退款', UNRECONCILED_ORDER: '待核對' };
const methodLabels: Record<string, string> = {
  CASH: '現金', CARD: '卡片', LINE_PAY: 'LINE Pay', TRANSFER: '轉帳', OTHER: '其他',
};
function displayMethod(method: string | null): string {
  if (!method) return '未確認';
  // Preserve unknown server codes rather than guessing their meaning.
  return Object.prototype.hasOwnProperty.call(methodLabels, method) ? methodLabels[method] : `未識別（${method}）`;
}
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' }).format(new Date());

export default function StoreDayPanel() {
  const { user, loading, hasPermission } = useAuth();
  const client = useQueryClient();
  const [date, setDate] = useState(today);
  const [page, setPage] = useState(1);
  const path = '/daily-settlements/v2/store-days/' + encodeURIComponent(date);
  const readerKey = ['store-day', user?.id ?? null] as const;
  const canRead = hasPermission('read:shifts');
  const ready = Boolean(user?.id && !loading && date && canRead);
  useEffect(() => {
    if (!user?.id || loading || canRead) return;
    const scope = { queryKey: ['store-day', user.id] };
    void client.cancelQueries(scope);
    client.setQueriesData(scope, () => null);
  }, [client, user?.id, loading, canRead]);
  const query = useQuery<ReturnType<typeof storeDayLedger.parse> | null>({
    queryKey: [...readerKey, date, page],
    enabled: ready,
    retry: false,
    queryFn: async ({ signal }) => {
      try {
        const response = (await api.get(path, { signal, params: { page } })).data;
        const result = storeDayLedger.parse(response.data);
        if (response.success !== true || result.date !== date || result.page !== page)
          throw new Error('日結回應與查詢不符');
        return result;
      } catch (error) {
        if (!signal.aborted && isReportAccessDenied(error)) {
          // Access is to the store, not just this page/date. Cancel other pre-denial
          // reads and replace every cached ledger for this reader with a tombstone.
          void client.cancelQueries({
            queryKey: readerKey,
            predicate: q => q.queryKey[2] !== date || q.queryKey[3] !== page,
          });
          client.setQueriesData({ queryKey: readerKey }, () => null);
        }
        throw error;
      }
    },
  });
  const close = useMutation({
    mutationFn: (fingerprint: string) => api.post(path + '/close', { fingerprint }),
    onSuccess: () => query.refetch(),
  });
  const day = ready ? query.data : undefined;
  const denied = !loading && (!canRead || (ready && query.data === null));
  return (
    <section className="card store-day-panel" aria-label="營業日逐筆對帳">
      <h2>營業日逐筆對帳</h2>
      <label>
        台北營業日{' '}
        <input
          type="date"
          value={date}
          onChange={(e) => {
            setDate(e.target.value);
            setPage(1);
            close.reset();
          }}
        />
      </label>
      {query.isLoading && <p role="status">載入明細中…</p>}
      {date && <ReportReadNotice label="日結明細" isError={query.isError || denied} error={denied ? { status: 403 } : query.error}
        hasData={day != null} isFetching={query.isFetching} onRetry={() => { if (ready) void query.refetch({ cancelRefetch: false }); }} />}
      {day && (
        <>
          <div className="store-day-summary" aria-label="營業日摘要">
            <dl>
              <div><dt>收款</dt><dd>{day.paid} 元</dd></div>
              <div><dt>退款</dt><dd>{day.refunded} 元</dd></div>
              <div><dt>淨現金</dt><dd>{day.netCash == null ? '待核對' : `${day.netCash} 元`}</dd></div>
            </dl>
            <p>{day.closedAt ? '已確認日結' : day.unresolved > 0 ? '有待核對紀錄，暫不能確認日結' : '尚未確認日結'}</p>
          </div>
          {day.unresolved > 0 && <p role="alert">{day.unresolved} 筆歷史訂單缺少可對帳的交易事實。</p>}
          {day.closedAt && (
            <p>
              已於 {new Date(day.closedAt).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })} 確認日結。
            </p>
          )}
          {day.changedAfterClose && <p role="alert">結算後出現交易變動，以下保留結算當時明細。</p>}
          <div className="store-day-table-scroll" role="region" aria-label="逐筆交易明細，可水平捲動" tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th>時間</th>
                <th>交易</th>
                <th>原單</th>
                <th>方式</th>
                <th>金額</th>
                <th>來源紀錄</th>
              </tr>
            </thead>
            <tbody>
              {day.events.map((event) => (
                <tr key={event.kind + event.id}>
                  <td>
                    {new Date(event.occurredAt).toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei' })}
                  </td>
                  <td><span className={`store-day-event store-day-event--${event.kind.toLowerCase()}`}>{labels[event.kind]}</span></td>
                  <td>{event.orderNumber ?? event.orderId}</td>
                  <td>{displayMethod(event.method)}</td>
                  <td>{event.amount ?? '待核對'}</td>
                  <td>{event.id}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          {!day.total && <p>當日尚無付款或退款。</p>}
          {day.total > day.pageSize && (
            <p>
              <button disabled={page === 1} onClick={() => setPage(page - 1)}>
                上一頁
              </button>{' '}
              第 {day.page} 頁{' '}
              <button disabled={page * day.pageSize >= day.total} onClick={() => setPage(page + 1)}>
                下一頁
              </button>
            </p>
          )}
          {!day.closedId && hasPermission('manage:shifts') && (
            <button
              className="btn btn-primary"
              disabled={Boolean(day.unresolved) || query.isError || query.isFetching || close.isPending}
              onClick={() => {
                if (window.confirm('確認保存此營業日的逐筆對帳結果？')) close.mutate(day.fingerprint);
              }}
            >
              確認逐筆日結
            </button>
          )}
          {day.closedId&&<CloseCorrections key={user?.id+':'+day.closedId} path={path} closeId={day.closedId} fingerprint={day.fingerprint}/>}
          {close.isError && <p role="alert">日結未獲確認。請先在班別管理完成各班現金實點並核對收款與退款，再重新查詢當日明細。</p>}
        </>
      )}
    </section>
  );
}
