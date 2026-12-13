import { useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useOrderDialog } from '../hooks/useOrderDialog';
import { checkoutDisplayAmount } from '../lib/checkoutDisplayAmount';
import type { PosReceipt } from '../services/reservedCheckout';
import { printReceipt, type ReceiptOutcome, type ReceiptPreview } from '../services/receiptService';
import { PAYMENT_LABELS } from '../constants';
import { useScannerSafeButtons } from '../hooks/useScannerSafeButtons';

interface Props {
  order: PosReceipt;
  returnFocus?: () => HTMLElement | null;
  onClose: () => void;
  onPrint: () => Promise<ReceiptPreview | void>;
}

export default function ReceiptModal({ order, onClose, onPrint, returnFocus }: Props) {
  const [printing, setPrinting] = useState(false);
  const [printError, setPrintError] = useState(false);
  const [previewDocument, setPreviewDocument] = useState<ReceiptPreview>();
  const [outcome, setOutcome] = useState<ReceiptOutcome>();
  const busy = useRef(false);
  const preview = previewDocument?.orderId === order.id ? previewDocument : undefined;

  async function requestPrint() {
    if (busy.current || outcome) return;
    busy.current = true;
    setPrinting(true);
    setPrintError(false);
    try {
      if (preview) {
        setOutcome(await printReceipt(preview));
      } else {
        const next = await onPrint();
        if (!next || next.orderId !== order.id) throw new Error('不同訂單');
        setPreviewDocument(next);
      }
    } catch {
      setPrintError(true);
    } finally {
      busy.current = false;
      setPrinting(false);
    }
  }

  const titleId = useId();
  // Start on the summary, not Print: a scanner's stray Enter must not open the cash drawer.
  const dialog = useOrderDialog(onClose, false, returnFocus, 'dialog');
  const keys = useScannerSafeButtons(dialog.overlayRef);

  return createPortal(
    <div ref={dialog.overlayRef} data-pos-modal="receipt" onKeyDown={event => { keys.onKeyDown(event); dialog.onKeyDown(event); }} onKeyUp={keys.onKeyUp} onBlur={keys.abandonKeys} onClickCapture={keys.abandonKeys} onPointerDown={event => {
      keys.abandonKeys();
      dialog.onPointerDown(event);
    }} data-testid="receipt-modal" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
      <div ref={dialog.dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} style={{ background: 'var(--bg-card)', borderRadius: 'var(--radius-md)', padding: 24, width: 'min(400px, calc(100vw - 32px))', overflowWrap: 'anywhere', boxSizing: 'border-box', maxHeight: 'calc(100dvh - 32px)', overflowY: 'auto', boxShadow: 'var(--shadow-lg)', textAlign: 'center' }}>
        <div style={{ fontSize: 32, marginBottom: 8 }}>完成</div>
        <h3 id={titleId} style={{ margin: '0 0 4px' }}>{order.reservation ? '保留交付完成' : '結帳完成'}</h3>
        {order.reservation && <p style={{ marginBottom: 8, color: 'var(--text-secondary)' }}>
          本次交付 {order.reservation.units}，累計 {order.reservation.delivered}，尚餘 {order.reservation.remaining} 基本單位
        </p>}
        <div style={{ color: 'var(--text-muted)', fontSize: 13, marginBottom: 16 }}>{order.orderNumber}</div>
        <div style={{ fontSize: 28, fontWeight: 700, color: 'var(--accent)', marginBottom: 8 }}>
          ${checkoutDisplayAmount(order.totalAmount)} 元
        </div>
        <div style={{ color: 'var(--text-secondary)', fontSize: 13, marginBottom: 24 }}>
          {order.payments?.length ? (
            <div aria-label="原單付款明細" role="group">
              {order.payments.map((p, i) => (
                <div key={i}>{PAYMENT_LABELS[p.method]} ${checkoutDisplayAmount(p.amount)} 元</div>
              ))}
            </div>
          ) : <>付款方式：{PAYMENT_LABELS[order.paymentMethod as keyof typeof PAYMENT_LABELS] ?? order.paymentMethod}</>}
        </div>
        {preview && <section aria-label="原單收據預覽" style={{ textAlign: 'left', marginBottom: 16 }}>
          <strong>收據預覽</strong>
          <pre style={{ fontSize: 12, lineHeight: 1.6, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
            background: 'var(--bg-page)', maxHeight: '28vh', overflowY: 'auto', padding: 8 }}>{preview.text}</pre>
          <small>文件指紋 {preview.sha256.slice(0, 12)} · 僅限核對本次預覽</small>
        </section>}
        {!order.reservation && !outcome && <p style={{ fontSize: 12, marginBottom: 12 }}>
          {preview ? '確認後開啟瀏覽器列印視窗，請自行核對是否出紙。' : '先預覽收據。預覽不會列印或開啟錢櫃。'}
        </p>}
        <div style={{ display: 'flex', gap: 12 }}>
          {!order.reservation && <button
            type="button"
            onClick={requestPrint}
            disabled={printing || Boolean(outcome)}
            style={{ flex: 1, padding: '10px', border: printError ? '1px solid #dc2626' : '1px solid var(--border)', borderRadius: 'var(--radius-sm)', background: printError ? '#fef2f2' : 'var(--bg-card)', color: printError ? '#b91c1c' : 'inherit', cursor: printing ? 'not-allowed' : 'pointer', fontSize: 14 }}
          >
            {printing ? '核對中…' : outcome ? '待核對出紙' : preview ? '開啟瀏覽器列印' : '列印收據'}
          </button>}
          <button
            type="button"
            data-testid="receipt-next-button"
            onClick={onClose}
            style={{ flex: 1, minHeight: 44, padding: '14px', background: order.reservation ? 'var(--accent-hover)' : 'var(--accent)', color: '#fff', border: 'none', borderRadius: 'var(--radius-sm)', cursor: 'pointer', fontSize: 15, fontWeight: 700 }}
          >
            下一筆交易
          </button>
        </div>
        {printError && <p role="alert">
          {preview ? '無法開啟列印視窗，請核對瀏覽器設定。' : '無法核對收據，請查詢原單。'} 已完成的結帳不受影響。
        </p>}
        {outcome && <p role="status">
          {outcome === 'DIALOG_OPENED' ? '已開啟瀏覽器列印視窗。' : outcome === 'UNKNOWN'
            ? '裝置回覆不明。' : '裝置已接收。'}
          請核對紙本，勿重複送出。原單已完成結帳。
        </p>}
      </div>
    </div>, document.body,
  );
}
