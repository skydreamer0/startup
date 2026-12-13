import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useOrderDialog } from '../hooks/useOrderDialog';
import './OrderDialogs.css';
import { readRefundOriginal, refundOriginalQuery } from '../../../packages/contracts/src/v2/refund';
import { checkoutDisplayAmount, receiptLineAmount } from '../lib/checkoutDisplayAmount';
import type { PosOrderSummary } from '../api/pos';
import { readRefundOriginalV2 } from '../api/contract-client.generated';
import { useCheckoutRecoveryStore } from '../store/checkoutRecoveryStore';
import PendingRefundRecovery from './PendingRefundRecovery';
import { registeredRefund, settlementReminder } from './refundDisplay';
import { useTodayOrders } from '../hooks/useTodayOrders';
import { PAYMENT_LABELS, PaymentMethod } from '../constants';

interface Props {
  checkoutScope: string;
  shiftId?: string;
  onRefund: (order: PosOrderSummary, recoveryIntentSnapshot?: string) => void;
  onClose: () => void;
  returnFocus?: HTMLElement | null;
}

const STATUS_LABEL: Record<string, string> = {
  completed: '已完成',
  refunded: '已退款',
  pending: '待處理',
  cancelled: '已取消',
};

const STATUS_COLOR: Record<string, string> = {
  completed: 'var(--success)',
  refunded: 'var(--danger)',
  pending: 'var(--warning)',
  cancelled: 'var(--text-muted)',
};

// A lookup is read-only. Opening the existing refund form does not post a refund.
function HistoricalReceipt({ scope, onOpen }: { scope: string; onOpen: (order: PosOrderSummary) => void }) {
  const [shown, setShown] = useState(false);
  const [number, setNumber] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const pending = useRef<AbortController | null>(null);
  const valid = refundOriginalQuery.safeParse({ orderNumber: number }).success;
  useEffect(() => {
    const clear = () => { pending.current?.abort(); pending.current = null; setBusy(false); setNotice(''); setNumber(''); setShown(false); };
    const unwatch = useCheckoutRecoveryStore.subscribe((next, previous) => { if (next.scope !== previous.scope) clear(); });
    const storage = (e: StorageEvent) => { if (!e.key || e.key === 'pos_accessToken') clear(); };
    window.addEventListener('storage', storage);
    return () => { pending.current?.abort(); unwatch(); window.removeEventListener('storage',storage); };
  }, [scope]);
  async function lookup(){
    const token = localStorage.getItem('pos_accessToken');
    if (!valid || !token || pending.current || useCheckoutRecoveryStore.getState().scope !== scope) return;
    const ctrl = new AbortController(); pending.current=ctrl; setBusy(true); setNotice('');
    const owns = () => !ctrl.signal.aborted && pending.current===ctrl && useCheckoutRecoveryStore.getState().scope===scope
      && localStorage.getItem('pos_accessToken')===token;
    try {
      const response=await readRefundOriginalV2({
        params:{orderNumber:number}, signal:ctrl.signal, headers:{'Cache-Control':'no-store'},
      });
      if(!owns())return;
      if(response.status !== 200) throw new Error('Unconfirmed original order');
      onOpen(readRefundOriginal(response.data, number).data);
    }catch { if(owns())setNotice('查不到可核對的原單。請確認完整單號、目前門市及主管權限；未送出退款。'); }
    finally { if(pending.current===ctrl){pending.current=null;if(!ctrl.signal.aborted)setBusy(false);} }
  }
  return <section aria-label="跨日退款原單核對">
    <button type="button" aria-expanded={shown} disabled={busy} onClick={()=>{setShown(!shown);setNumber('');setNotice('');}}>跨日或其他班別的退款</button>
    {shown && <form onSubmit={e=>{e.preventDefault();void lookup();}}>
      <label>收據上的完整原單號 <input value={number} disabled={busy} autoComplete="off" maxLength={18} placeholder="POS-YYYYMMDD-00001"
        onChange={e=>{setNumber(e.target.value.trim().toUpperCase());setNotice('');}} /></label>
      <button type="submit" disabled={!valid||busy}>{busy?'查詢中…':'查原單並開啟核對'}</button>
      <p>限有權限的主管，僅查本門市一筆原單。核對後仍須另行確認退款。</p>
      {notice && <p role="alert">{notice}</p>}
    </form>}
  </section>;
}

export default function OrderLookupModal({ checkoutScope, shiftId, onRefund, onClose, returnFocus }: Props) {
  const [search, setSearch] = useState('');
  const titleId = useId();
  const dialog = useOrderDialog(onClose, false, returnFocus);
  const [expanded, setExpanded] = useState<string | null>(null);

  const { data, isPending, isError, isFetching, isPaused, refetch } = useTodayOrders(checkoutScope, shiftId);
  const orders = data ?? [];

  const filtered = orders.filter((o) =>
    !search ||
    o.orderNumber?.toLowerCase().includes(search.toLowerCase()) ||
    o.items.some((i) => i.product.name.toLowerCase().includes(search.toLowerCase())),
  );

  return createPortal(
    <div ref={dialog.overlayRef} data-pos-modal="order-lookup" className="pos-order-overlay" onKeyDown={dialog.onKeyDown} onPointerDown={dialog.onPointerDown} onClick={event => { if (event.target === event.currentTarget) dialog.close(); }}>
      <div ref={dialog.dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="pos-order-dialog pos-order-lookup-dialog">
        {/* Header */}
        <div style={{ padding: '20px 24px 16px', borderBottom: '1.5px solid var(--border)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
            <h3 id={titleId} style={{ margin: 0, fontSize: 16 }}>今日訂單</h3>
            <button type="button" aria-label="關閉今日訂單" onClick={dialog.close} style={{ background: 'none', border: 'none', fontSize: 20, cursor: 'pointer', color: 'var(--text-muted)', lineHeight: 1 }}>×</button>
          </div>
          <PendingRefundRecovery key={checkoutScope} scope={checkoutScope} onOpen={onRefund} />
          {/* From the initially focused search, Tab keeps today’s row next; Shift+Tab reaches another receipt. */}
          <HistoricalReceipt key={'lookup:'+checkoutScope} scope={checkoutScope} onOpen={onRefund} />
          <input
            aria-label="搜尋今日訂單"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜尋訂單號或商品名稱..."
            style={{ width: '100%', boxSizing: 'border-box', padding: '8px 14px', border: '1.5px solid var(--border)', borderRadius: 'var(--radius-full)', fontSize: 13, background: 'var(--bg-app)' }}
          />
        </div>

        {/* List */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '8px 0' }}>
          {isPaused && <div role="alert">等待連線核對今日訂單。暫停新增退款。</div>}
          {isPending && !isPaused && <div style={{ padding: '32px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>載入中...</div>}
          {!isPending && !isPaused && !isError && data !== null && filtered.length === 0 && (
            <div style={{ padding: '32px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>今日無訂單紀錄</div>
          )}
          {!isPaused && (isError || data === null) && (
            <div role="alert" style={{ padding: '16px 24px', color: 'var(--danger)', fontSize: 13 }}>
              {data === null ? '今日訂單存取被拒絕，不顯示先前資料。'
                : '今日訂單載入失敗' + (orders.length > 0 ? '，目前顯示的紀錄可能已過期。' : '。')}
              <button type="button" disabled={isFetching} onClick={() => void refetch()}>重新載入</button>
            </div>
          )}
          {filtered.map((order) => {
            const registered = registeredRefund(order);
            const description = titleId + '-payment-' + order.id;
            const canOpen = order.status === 'completed' && order.paymentStatus !== 'refunded'
              && order.paymentStatus !== 'unpaid' && !isError && !isFetching && !isPaused;
            return (
              <div key={order.id} style={{ borderBottom: '1px solid var(--border)' }}>
                {/* Row */}
                <button
                  type="button"
                  aria-expanded={expanded === order.id}
                  aria-controls={`${titleId}-${order.id}`}
                  aria-describedby={description + ' ' + description + '-lines'}
                  aria-label={`${expanded === order.id ? '收合' : '展開'}訂單 ${order.orderNumber ?? order.id.slice(0, 8)}`}
                  className="pos-order-disclosure"
                  style={{ padding: '12px 24px', display: 'flex', alignItems: 'center', gap: 12, cursor: 'pointer' }}
                  onClick={() => setExpanded(expanded === order.id ? null : order.id)}
                >
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)' }}>{order.orderNumber ?? order.id.slice(0, 8)}</span>
                      <span style={{ fontSize: 11, color: STATUS_COLOR[order.status] ?? 'var(--text-muted)', background: `${STATUS_COLOR[order.status]}1a`, padding: '1px 8px', borderRadius: 999, fontWeight: 600 }}>
                        {STATUS_LABEL[order.status] ?? order.status}
                      </span>
                    </span>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3 }}>
                      {new Date(order.createdAt).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' })}
                      {' · '}
                      付款摘要 {PAYMENT_LABELS[order.paymentMethod as PaymentMethod] ?? order.paymentMethod}
                      {' · '}
                      <span id={description + '-lines'}>{order.items.length} 筆明細</span>
                    </span>
                  </span>
                  <span style={{ textAlign: 'right' }}>
                    <span style={{ display: 'block', fontSize: 12 }}>原單金額</span>
                    <span style={{ fontSize: 16, fontWeight: 800, color: 'var(--accent)', whiteSpace: 'nowrap' }}>
                      ${checkoutDisplayAmount(order.totalAmount)}
                    </span>
                  </span>
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{expanded === order.id ? '▲' : '▼'}</span>
                </button>
                <div id={description} style={{ padding: '0 24px 8px', fontSize: 13, color: 'var(--text-secondary)' }}>
                  {registered ? <><strong>{registered}</strong>。{settlementReminder(order.paymentMethod)}</>
                    : order.paymentStatus === 'unpaid' ? '本機未收款'
                    : order.paymentStatus === 'paid' ? '本機已收款'
                    : '原單未提供付款狀態，請核對付款與退款紀錄。'}
                </div>
                {expanded === order.id && (
                  <div id={`${titleId}-${order.id}`} style={{ padding: '0 24px 14px', background: 'var(--bg-app)' }}>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 8 }}>品項明細（單價 × 數量，未分攤整單折扣）</div>
                    {order.items.map((item) => (
                      <div key={item.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>
                        <span>{item.product.name} × {item.quantity}</span>
                        <span>${receiptLineAmount(item.finalUnitPrice ?? item.unitPrice, item.quantity)}</span>
                      </div>
                    ))}
                    {canOpen && (
                      <button
                        type="button"
                        onClick={() => onRefund(order)}
                        style={{ marginTop: 10, width: '100%', padding: '9px', background: '#FEF2F2', color: 'var(--danger)', border: '1px solid #FECACA', borderRadius: 'var(--radius-sm)', cursor: 'pointer', fontSize: 13, fontWeight: 700 }}
                      >
                        退款此訂單
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>, document.body
  );
}
