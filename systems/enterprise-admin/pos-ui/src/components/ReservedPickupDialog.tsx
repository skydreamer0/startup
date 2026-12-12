import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isAxiosError } from 'axios';
import type { ActiveShift, PosCustomerLookup } from '@pharmasaas/types';
import { checkoutResponseDataV1 } from '../../../packages/contracts/src/v1/checkout-result';
import { posApi } from '../api/pos';
import type { PaymentMethod } from '../constants';
import { useOrderDialog } from '../hooks/useOrderDialog';
import { useScannerSafeButtons } from '../hooks/useScannerSafeButtons';
import { checkoutDisplayAmount } from '../lib/checkoutDisplayAmount';
import { humanAmount } from '../services/splitTenderAmounts';
import {
  matchesPickupDetail, ownsShift, parsePickupPage, pickupBlock, quotePickup, taipeiDate,
  type PickupPage, type PickupQuote, type ReservationLine,
} from '../services/reservedCheckout';
import PaymentModal from './PaymentModal';
import './reservedPickup.css';

type Props = {
  scope: string;
  shift: ActiveShift;
  customer: PosCustomerLookup;
  sessionCurrent: () => boolean;
  submit: (quote: PickupQuote, method: PaymentMethod) => Promise<boolean>;
  onClose: () => void;
  returnFocus: HTMLElement | null;
};

const deadline = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function describeError(error: unknown) {
  const code = error instanceof Error && error.message;
  if (code === 'PICKUP_DENIED' || (isAxiosError(error) && error.response?.status === 403))
    return '無法交付。請核對保留與收銀權限、門市政策及過帳狀態。';
  if (code === 'STALE_PICKUP') return '保留、批次或價格已變更。請重新查詢並核對。';
  if (code === 'SHIFT') return '本人班別已變更或跨日。請關閉視窗並重新整理收銀台。';
  if (code === 'PERSIST') return '無法保存交付意圖。請先重新整理，核對原交易與瀏覽器儲存空間。';
  return '無法核對最新保留資料。請確認連線及登入身分後再查詢。';
}

// Only keep this customer's page in memory. The server enumerates a bounded
// store window, so a page with zero matches does not imply the search is over.
export default function ReservedPickupDialog({ scope, shift, customer, sessionCurrent, submit, onClose, returnFocus }: Props) {
  const [cursors, setCursors] = useState<string[]>([]);
  const [reload, setReload] = useState(0);
  const [page, setPage] = useState<PickupPage | null>(null);
  const [selected, setSelected] = useState<ReservationLine | null>(null);
  const [raw, setRaw] = useState('');
  const [payment, setPayment] = useState<PickupQuote | null>(null);
  const [method, setMethod] = useState<PaymentMethod>('CASH');
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const after = cursors[cursors.length - 1];
  const customerId = customer.id, shiftId = shift.id;
  const name = Array.from(customer.name?.trim() ?? '')[0];
  const digits = customer.phone?.replace(/\D/g, '').slice(-4);
  const customerLabel = [name && name + '＊', digits?.length === 4 && '末四碼 ' + digits].filter(Boolean).join(' · ')
    || '編號末六碼 ' + customerId.slice(-6);

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    setPage(null); setError(null); setSelected(null); setRaw('');
    async function load() {
      if (!sessionCurrent()) throw Error('Session changed');
      const response = await posApi.listPickupReservations(after, controller.signal);
      const next = parsePickupPage(checkoutResponseDataV1(response.data), scope, customerId, after);
      if (!sessionCurrent()) throw Error('Session changed');
      if (!controller.signal.aborted) setPage(next);
    }
    void load().catch(reason => {
      if (!controller.signal.aborted) setError(describeError(reason));
    }).finally(() => { if (request.current === controller) request.current = null; });
    return () => { controller.abort(); request.current?.abort(); request.current = null; };
  }, [after, reload, scope, customerId, sessionCurrent]);

  // Re-read both the display projection (including price and current policy)
  // and exact latest event. The checkout transaction remains authoritative.
  async function recheck(quote: PickupQuote, collecting: boolean) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setChecking(true);
    try {
      if (!sessionCurrent()) throw Error('Session changed');
      const current = await posApi.getActiveShift(signal);
      if (!current.data.success || !ownsShift(current.data.data, scope, shiftId)) throw Error('SHIFT');
      const list = await posApi.listPickupReservations(after, signal);
      const refreshed = parsePickupPage(checkoutResponseDataV1(list.data), scope, customerId, after);
      const fresh = refreshed.items.find(row => row.reservationId === quote.line.reservationId);
      if (!fresh || JSON.stringify(fresh) !== JSON.stringify(quote.line) || pickupBlock(fresh)) throw Error('STALE_PICKUP');
      const detail = await posApi.getPickupReservation(fresh.reservationId, signal);
      if (!matchesPickupDetail(checkoutResponseDataV1(detail.data), scope, fresh)) throw Error('STALE_PICKUP');
      if (signal.aborted || controller !== request.current) return;
      if (!sessionCurrent() || pickupBlock(fresh)) throw Error('STALE_PICKUP');
      if (!collecting) { setMethod('CASH'); setPayment(quote); }
      else if (!await submit(quote, method)) throw Error('PERSIST');
    } catch (reason) {
      if (signal.aborted) return;
      setPayment(null); setSelected(null); setPage(null); setRaw('');
      setError(describeError(reason));
    } finally {
      if (request.current === controller) { request.current = null; setChecking(false); }
    }
  }

  if (payment) return <PaymentModal
    reserved={{ quote: payment, customerLabel, paymentMethod: method, onMethod: setMethod }}
    loading={checking} salesStaffName={shift.staff.fullName}
    onClose={() => setPayment(null)} onConfirm={() => void recheck(payment, true)} />;

  return <Picker
    checking={checking} returnFocus={returnFocus} onClose={onClose}
    customerLabel={customerLabel} page={page} error={error} selected={selected} raw={raw}
    onSelect={row => { setSelected(row); setRaw(''); }} onQuantity={setRaw}
    pageNumber={cursors.length + 1} onRefresh={() => setReload(value => value + 1)}
    onNext={() => { if (page?.after) setCursors([...cursors, page.after]); }}
    onPrev={() => setCursors(cursors.slice(0, -1))}
    onPayment={quote => void recheck(quote, false)}
  />;
}

function LineSummary({ row }: { row: ReservationLine }) {
  return <>
    <strong>{row.name}</strong>
    <p>{row.sku} · 保留編號末六碼 {row.reservationId.slice(-6)} · 第 {row.revision} 版</p>
    <dl className="pickup-facts">
      <div><dt>批號</dt><dd>{row.batchNumber}</dd></div>
      <div><dt>庫位</dt><dd>{row.locationCode}</dd></div>
      <div><dt>批次效期</dt><dd>{taipeiDate(row.batchExpiryDate)}</dd></div>
      <div><dt>基本單價</dt><dd>{checkoutDisplayAmount(row.unitPrice)} 元／{row.stockUnitLabel || '單位未確認'}</dd></div>
    </dl>
    <p>保留至 {deadline.format(new Date(row.expiresAt))}（台北）</p>
    <p>原訂 {row.quantity} · 已交 {row.delivered} · <strong>尚餘 {row.remaining} {row.stockUnitLabel}</strong></p>
  </>;
}

type PickerProps = Pick<Props, 'onClose' | 'returnFocus'> & {
  customerLabel: string;
  checking: boolean;
  page: PickupPage | null;
  error: string | null;
  selected: ReservationLine | null;
  raw: string;
  pageNumber: number;
  onRefresh: () => void;
  onNext: () => void;
  onPrev: () => void;
  onSelect: (line: ReservationLine | null) => void;
  onQuantity: (quantity: string) => void;
  onPayment: (quote: PickupQuote) => void;
};

function Picker({ onClose, returnFocus, checking, customerLabel, page, error, selected, raw,
  pageNumber, onRefresh, onNext, onPrev, onSelect, onQuantity, onPayment }: PickerProps) {
  const dialog = useOrderDialog(onClose, false, returnFocus, 'dialog');
  const keys = useScannerSafeButtons(dialog.overlayRef);
  const input = useRef<HTMLInputElement>(null);
  const previous = useRef<string | null>(null);
  const backTarget = useRef<HTMLButtonElement | null>(null);
  const quote = selected && quotePickup(selected, raw);
  useLayoutEffect(() => {
    if (checking) dialog.dialogRef.current?.focus();
    else if (selected) {
      input.current?.focus();
      input.current?.scrollIntoView?.({ block: 'center' });
    }
    else if (backTarget.current?.isConnected) { backTarget.current.focus(); previous.current = null; }
    else dialog.dialogRef.current?.focus();
  }, [checking, selected, page, dialog.dialogRef]);
  return createPortal(
    <div ref={dialog.overlayRef} data-pos-modal="pickup" className="pickup-overlay"
      onKeyDown={event => { keys.onKeyDown(event); dialog.onKeyDown(event); }}
      onKeyUp={keys.onKeyUp} onBlur={keys.abandonKeys} onClickCapture={keys.abandonKeys}
      onPointerDown={event => { keys.abandonKeys(); dialog.onPointerDown(event); }}>
      <div ref={dialog.dialogRef} role="dialog" aria-modal="true" aria-labelledby="pickup-title"
        aria-busy={checking || (!page && !error)} tabIndex={-1} className="pickup-dialog">
        <header>
          <div>
            <h2 id="pickup-title">保留交付</h2>
            <p>會員 {customerLabel}</p>
          </div>
          <button type="button" onClick={dialog.close}>關閉</button>
        </header>
        <div className="pickup-scroll">
          {error ? <>
            <p role="alert">{error}</p>
            <button type="button" onClick={onRefresh}>重新查詢</button>
          </> : !page ? <p role="status">正在查詢保留…</p> : selected ? <>
            <LineSummary row={selected} />
            <label htmlFor="pickup-quantity">本次交付數量（{selected.stockUnitLabel}）</label>
            <input ref={input} id="pickup-quantity" inputMode="numeric" type="text" autoComplete="off"
              value={raw} disabled={checking} aria-invalid={!!raw && !quote}
              aria-describedby="pickup-guidance" onChange={event => onQuantity(event.target.value)} />
            <p id="pickup-guidance" role="status">{!raw ? `請輸入 1 至 ${selected.remaining} 的整數。`
              : !quote ? '請核對整數數量、保留期限與金額範圍。'
              : `交付後尚餘 ${selected.remaining - quote.quantity} ${selected.stockUnitLabel}`}</p>
          </> : <>
            <p>本店未結清清單第 {pageNumber} 頁，每頁最多 25 筆。只顯示本會員的保留。</p>
            {!page.items.length && <p role="status">{page.after || pageNumber > 1 ? '本頁沒有符合的保留，請核對其他頁。' : '這位會員目前沒有未結清的保留。'}</p>}
            {page.items.map(row => {
              const blocked = pickupBlock(row);
              return <article key={row.reservationId}>
                <LineSummary row={row} />
                {blocked ? <p className="pickup-block">{blocked}</p>
                  : <button type="button" className="pickup-primary"
                    ref={node => { if (previous.current === row.reservationId) backTarget.current = node; }}
                    onClick={() => {
                    previous.current = row.reservationId;
                    onSelect(row);
                  }}>選取批號 {row.batchNumber}</button>}
              </article>;
            })}
          </>}
          {checking && <p role="status">正在核對當班、權限與保留…</p>}
        </div>
        {page && <footer>
          {selected ? <>
            <p role="status" className="pickup-total">本次應收 <strong>{quote ? humanAmount(quote.total) + ' 元' : '待核對'}</strong></p>
            <button type="button" disabled={checking} onClick={() => onSelect(null)}>返回清單</button>
            <button type="button" className="pickup-primary" disabled={checking || !quote}
              onClick={() => quote && onPayment(quote)}>核對並收款</button>
          </> : <>
            <button type="button" onClick={onRefresh}>重新查詢</button>
            {pageNumber > 1 && <button type="button" onClick={onPrev}>上一頁</button>}
            {page.after && <button type="button" onClick={onNext}>下一頁</button>}
          </>}
        </footer>}
      </div>
    </div>, document.body);
}
