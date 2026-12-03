import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { storeDayLedger } from '../../../../packages/contracts/src/v2/store-day';
import api from '../../api/client';
import ReportReadNotice from '../../components/ReportReadNotice';
import { useGuardedRead } from '../../hooks/useGuardedRead';
import { useAuth } from '../../hooks/authContext';

const labels = { PAYMENT: '收款', REFUND: '退款', UNRECONCILED_ORDER: '待核對' };
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' }).format(new Date());

export default function StoreDayPanel() {
  const { hasPermission } = useAuth();
  const [date, setDate] = useState(today);
  const [page, setPage] = useState(1);
  const path = '/daily-settlements/v2/store-days/' + encodeURIComponent(date);
  const query = useGuardedRead({
    queryKey: ['store-day', date, page],
    enabled: Boolean(date),
    retry: false,
    queryFn: async ({ signal }) =>
      storeDayLedger.parse((await api.get(path, { signal, params: { page } })).data.data),
  });
  const close = useMutation({
    mutationFn: (fingerprint: string) => api.post(path + '/close', { fingerprint }),
    onSuccess: () => query.refetch(),
  });
  const day = query.data;
  return (
    <section className="card" style={{ padding: 20, marginBottom: 20 }} aria-label="營業日逐筆對帳">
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
      {date && <ReportReadNotice label="日結明細" isError={query.isError} error={query.error}
        hasData={day !== undefined} isFetching={query.isFetching} onRetry={() => { void query.refetch({ cancelRefetch: false }); }} />}
      {day && (
        <>
          <p>
            收款 {day.paid} 元 · 退款 {day.refunded} 元 · 淨現金 {day.netCash ?? '待核對'} 元
          </p>
          {day.unresolved > 0 && <p role="alert">{day.unresolved} 筆歷史訂單缺少可對帳的交易事實。</p>}
          {day.closedAt && (
            <p>
              已於 {new Date(day.closedAt).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })} 確認日結。
            </p>
          )}
          {day.changedAfterClose && <p role="alert">結算後出現交易變動，以下保留結算當時明細。</p>}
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
                  <td>{labels[event.kind]}</td>
                  <td>{event.orderNumber ?? event.orderId}</td>
                  <td>{event.method ?? '未知'}</td>
                  <td>{event.amount ?? '待核對'}</td>
                  <td>{event.id}</td>
                </tr>
              ))}
            </tbody>
          </table>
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
          {close.isError && <p role="alert">日結未獲確認。請重新查詢，核對權限、政策與當日明細。</p>}
        </>
      )}
    </section>
  );
}
