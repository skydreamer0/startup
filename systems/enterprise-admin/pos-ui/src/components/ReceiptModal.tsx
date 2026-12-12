import { useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { useOrderDialog } from '../hooks/useOrderDialog';
import { checkoutDisplayAmount } from '../lib/checkoutDisplayAmount';
import type { PosReceipt } from '../services/reservedCheckout';
import { PAYMENT_LABELS } from '../constants';
import { useScannerSafeButtons } from '../hooks/useScannerSafeButtons';

interface Props {
  order: PosReceipt;
  returnFocus?: () => HTMLElement | null;
  onClose: () => void;
  onPrint: () => Promise<void>;
}

export default function ReceiptModal({ order, onClose, onPrint, returnFocus }: Props) {
  const [printing, setPrinting] = useState(false);
  const [printError, setPrintError] = useState(false);

  const titleId = useId();
  // Start on the summary, not Print: a scanner's stray Enter must not open the cash drawer.
  const dialog = useOrderDialog(onClose, false, returnFocus, 'dialog');
  const keys = useScannerSafeButtons(dialog.overlayRef);

  return createPortal(
    <div ref={dialog.overlayRef} data-pos-modal="receipt" onKeyDown={event => { keys.onKeyDown(event); dialog.onKeyDown(event); }} onKeyUp={keys.onKeyUp} onBlur={keys.abandonKeys} onClickCapture={keys.abandonKeys} onPointerDown={event => {
      keys.abandonKeys();
      dialog.onPointerDown(event);
    }} data-testid="receipt-modal" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
      <div ref={dialog.dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} style={{ background: 'var(--bg-card)', borderRadius: 'var(--radius-md)', padding: 24, width: 'min(400px, calc(100vw - 32px))', overflowWrap: 'anywhere', maxHeight: 'calc(100dvh - 32px)', overflowY: 'auto', boxShadow: 'var(--shadow-lg)', textAlign: 'center' }}>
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
          付款方式：{PAYMENT_LABELS[order.paymentMethod as keyof typeof PAYMENT_LABELS] ?? order.paymentMethod}
        </div>
        <div style={{ display: 'flex', gap: 12 }}>
          {!order.reservation && <button
            type="button"
            onClick={async () => {
              setPrinting(true);
              setPrintError(false);
              try {
                await onPrint();
              } catch {
                setPrintError(true);
              } finally {
                setPrinting(false);
              }
            }}
            disabled={printing}
            style={{ flex: 1, padding: '10px', border: printError ? '1px solid #dc2626' : '1px solid var(--border)', borderRadius: 'var(--radius-sm)', background: printError ? '#fef2f2' : 'var(--bg-card)', color: printError ? '#b91c1c' : 'inherit', cursor: printing ? 'not-allowed' : 'pointer', fontSize: 14 }}
          >
            {printing ? '列印中...' : printError ? '重試列印' : '列印收據'}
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
        {printError && (
          <div style={{ marginTop: 10, color: '#b91c1c', fontSize: 12 }}>
            列印失敗，請確認印表機後重試
          </div>
        )}
      </div>
    </div>, document.body,
  );
}
