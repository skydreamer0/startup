import { useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useOrderDialog } from '../hooks/useOrderDialog';
import { isImeKey } from '../lib/ime';
import { useModalButtonGuard } from '../hooks/useScannerSafeButtons';
import { onlineManager, useQuery, useQueryClient } from '@tanstack/react-query';
import { posApi, ShiftReport } from '../api/pos';
import { PAYMENT_LABELS, PaymentMethod } from '../constants';
import { checkoutDisplayAmount } from '../lib/checkoutDisplayAmount';

interface Props {
  shiftId: string;
  onClose: () => void;
}

function ReportRow({ label, value, bold, danger }: { label: string; value: string; bold?: boolean; danger?: boolean }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid var(--border)', fontSize: bold ? 15 : 13 }}>
      <span style={{ color: 'var(--text-secondary)', fontWeight: bold ? 700 : 400 }}>{label}</span>
      <span style={{ fontWeight: bold ? 800 : 500, color: danger ? 'var(--danger)' : bold ? 'var(--accent)' : 'var(--text-primary)' }}>{value}</span>
    </div>
  );
}

// V1 returns signed net sales, tenders and drawer balances. Use the same
// display precision on screen and paper without recalculating any totals.
function reportMoney(value: number) {
  return `${value < 0 ? '-' : ''}$${checkoutDisplayAmount(Math.abs(value))}`;
}

function printReport(report: ShiftReport) {
  const lines = [
    '============================',
    '         班別報表',
    '============================',
    `員工：${report.staffName}`,
    `開班：${new Date(report.openedAt).toLocaleString('zh-TW')}`,
    report.closedAt ? `關班：${new Date(report.closedAt).toLocaleString('zh-TW')}` : '（班別進行中）',
    '----------------------------',
    `銷售筆數：${report.orderCount}`,
    `退款筆數：${report.refundCount}`,
    '----------------------------',
    `毛銷售額：${reportMoney(report.grossSales)}`,
    `折扣合計：${reportMoney(-report.discountTotal)}`,
    `退款合計：${reportMoney(-report.refundTotal)}`,
    `淨銷售額：${reportMoney(report.netTotal)}`,
    '----------------------------',
    '付款方式明細：',
    ...Object.entries(report.paymentBreakdown).map(
      ([method, amount]) => `  ${PAYMENT_LABELS[method as PaymentMethod] ?? method}：${reportMoney(amount)}`,
    ),
    '----------------------------',
    `開班現金：${reportMoney(report.openingCash)}`,
    `現金應在：${reportMoney(report.cashBalance)}`,
    report.closingCash != null ? `實際現金：${reportMoney(report.closingCash)}` : '',
    '============================',
  ].filter(Boolean).join('\n');

  const win = window.open('', '_blank', 'width=400,height=600');
  if (win) {
    win.document.write(`<pre style="font-family:monospace;font-size:13px;padding:16px">${lines}</pre>`);
    win.document.close();
    win.print();
    win.close();
  }
}

export default function ShiftReportModal({ shiftId, onClose }: Props) {
  const dialog = useOrderDialog(onClose, false, undefined, 'dialog');
  const buttons = useModalButtonGuard(dialog.overlayRef);
  const online = useSyncExternalStore(onlineManager.subscribe, () => onlineManager.isOnline());
  const client = useQueryClient();
  const queryKey = ['shift-report', shiftId];
  const { data, isFetching, isPaused, error, refetch } = useQuery({
    queryKey,
    enabled: online,
    queryFn: () => posApi.getShiftReport(shiftId).then((r) => r.data.data),
  });

  // A refetch can leave earlier totals in the query cache. Never display or print
  // those totals while a fresh report is pending, offline or has failed.
  const offline = !online || isPaused;
  const report = isFetching || offline || error ? undefined : data;
  function printCurrent() {
    // The network or cache can change before React replaces the old button.
    const state = client.getQueryState(queryKey);
    if (onlineManager.isOnline() && report && state?.fetchStatus === 'idle'
        && state.status === 'success' && state.data === report) printReport(report);
  }
  return createPortal(
    <div ref={dialog.overlayRef} {...buttons} data-pos-modal="shift-report" onPointerDown={dialog.onPointerDown}
      onKeyDown={event => {
        if (isImeKey(event.nativeEvent)) { event.stopPropagation(); return; }
        dialog.onKeyDown(event);
      }}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }} onClick={onClose}>
      <div ref={dialog.dialogRef} role="dialog" aria-modal="true" aria-label="班別報表" tabIndex={-1}
        style={{ background: 'var(--bg-card)', borderRadius: 'var(--radius-md)', width: 440, maxWidth: '96vw', maxHeight: '85vh', display: 'flex', flexDirection: 'column', boxShadow: 'var(--shadow-lg)' }} onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div style={{ padding: '20px 24px 16px', borderBottom: '1.5px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 16 }}>班別報表</h3>
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>{report ? (report.closedAt ? 'Z-Report（已關班）' : 'X-Report（班別進行中）') : ''}</div>
          </div>
          <button type="button" data-modal-dismiss="" aria-label="關閉班別報表" onClick={onClose} style={{ background: 'none', border: 'none', fontSize: 20, cursor: 'pointer', color: 'var(--text-muted)' }}>×</button>
        </div>

        {/* Body */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '16px 24px' }}>
          {(offline || isFetching) && <div role="status" style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 32, fontSize: 13 }}>
            {offline ? '目前離線，恢復連線後將重新讀取報表。' : data ? '正在更新班別報表…' : '載入中...'}
          </div>}
          {!offline && !isFetching && error && <div style={{ textAlign: 'center', color: 'var(--danger)', padding: 32, fontSize: 13 }} role="alert">無法讀取班別報表。<button type="button" onClick={() => void refetch()}>重新讀取</button></div>}
          {report && (
            <>
              <div style={{ marginBottom: 16 }}>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 4 }}>員工</div>
                <div style={{ fontSize: 15, fontWeight: 700 }}>{report.staffName}</div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                  {new Date(report.openedAt).toLocaleString('zh-TW')}
                  {report.closedAt && ` → ${new Date(report.closedAt).toLocaleString('zh-TW')}`}
                </div>
              </div>

              <ReportRow label="銷售筆數" value={`${report.orderCount} 筆`} />
              <ReportRow label="退款筆數" value={`${report.refundCount} 筆`} danger={report.refundCount > 0} />

              <div style={{ marginTop: 12, marginBottom: 4, fontSize: 11, color: 'var(--text-muted)', fontWeight: 700, letterSpacing: '0.05em' }}>銷售摘要</div>
              <ReportRow label="毛銷售額" value={reportMoney(report.grossSales)} />
              <ReportRow label="折扣合計" value={reportMoney(-report.discountTotal)} danger={report.discountTotal > 0} />
              <ReportRow label="退款合計" value={reportMoney(-report.refundTotal)} danger={report.refundTotal > 0} />
              <ReportRow label="淨銷售額" value={reportMoney(report.netTotal)} bold />

              <div style={{ marginTop: 12, marginBottom: 4, fontSize: 11, color: 'var(--text-muted)', fontWeight: 700, letterSpacing: '0.05em' }}>付款方式</div>
              {Object.entries(report.paymentBreakdown).map(([method, amount]) => (
                <ReportRow key={method} label={PAYMENT_LABELS[method as PaymentMethod] ?? method} value={reportMoney(amount)} />
              ))}

              <div style={{ marginTop: 12, marginBottom: 4, fontSize: 11, color: 'var(--text-muted)', fontWeight: 700, letterSpacing: '0.05em' }}>現金核對</div>
              <ReportRow label="開班現金" value={reportMoney(report.openingCash)} />
              <ReportRow label="現金應在" value={reportMoney(report.cashBalance)} bold />
              {report.closingCash != null && (
                <ReportRow
                  label="實際現金"
                  value={reportMoney(report.closingCash)}
                  danger={report.closingCash !== report.cashBalance}
                />
              )}
            </>
          )}
        </div>

        {/* Footer */}
        {report && (
          <div style={{ padding: '14px 24px', borderTop: '1.5px solid var(--border)', display: 'flex', gap: 10 }}>
            <button
              type="button"
              onClick={printCurrent}
              style={{ flex: 1, padding: '11px', border: '1.5px solid var(--border)', borderRadius: 'var(--radius-sm)', background: 'var(--bg-card)', cursor: 'pointer', fontSize: 14, fontWeight: 600 }}
            >
              🖨 列印報表
            </button>
            <button
              type="button"
              data-modal-dismiss=""
              onClick={onClose}
              style={{ flex: 1, padding: '11px', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: 'var(--radius-sm)', cursor: 'pointer', fontSize: 14, fontWeight: 700 }}
            >
              關閉
            </button>
          </div>
        )}
      </div>
    </div>, document.body,
  );
}
