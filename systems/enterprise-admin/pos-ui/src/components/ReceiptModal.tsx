import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useOrderDialog } from '../hooks/useOrderDialog';
import { checkoutDisplayAmount } from '../lib/checkoutDisplayAmount';
import { CheckoutResult } from '../api/pos';
import { PAYMENT_LABELS } from '../constants';
import { BARCODE_KEY_GAP_MS, BARCODE_MIN_CODE_LENGTH } from '../services/barcodeService';

interface Props {
  order: CheckoutResult;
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
  const burst = useRef({ characters: 0, suffixSpaces: 0, lastKeyAt: 0 });
  const resetBurst = () => { burst.current.characters = burst.current.suffixSpaces = 0; };
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const scan = burst.current;
    if (event.timeStamp - scan.lastKeyAt > BARCODE_KEY_GAP_MS) resetBurst();
    // Scan input belongs to neither receipt action. Keep only a bounded count;
    // don't forward a code to the cart or interfere with an ordinary button click.
    if (event.key === 'Enter') {
      if (scan.characters >= BARCODE_MIN_CODE_LENGTH || event.repeat || event.nativeEvent.isComposing) event.preventDefault();
      resetBurst();
    } else if (event.key === ' ') {
      if (scan.characters > 0) {
        event.preventDefault();
        scan.suffixSpaces = Math.min(scan.suffixSpaces + 1, BARCODE_MIN_CODE_LENGTH);
        scan.lastKeyAt = event.timeStamp;
      }
    } else if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey && !event.nativeEvent.isComposing) {
      scan.characters = Math.min(scan.characters + scan.suffixSpaces + 1, BARCODE_MIN_CODE_LENGTH);
      scan.suffixSpaces = 0;
      scan.lastKeyAt = event.timeStamp;
    } else if (event.key !== 'Shift') {
      // Explicit focus navigation or cancelling ends the burst; Shift is also
      // used by keyboard-wedge scanners to emit uppercase characters.
      resetBurst();
    }
    dialog.onKeyDown(event);
  }

  return createPortal(
    <div ref={dialog.overlayRef} data-pos-modal="receipt" onKeyDown={onKeyDown} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) resetBurst();
    }} onPointerDown={dialog.onPointerDown} data-testid="receipt-modal" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
      <div ref={dialog.dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} style={{ background: 'var(--bg-card)', borderRadius: 'var(--radius-md)', padding: 32, width: 400, boxShadow: 'var(--shadow-lg)', textAlign: 'center' }}>
        <div style={{ fontSize: 32, marginBottom: 8 }}>完成</div>
        <h3 id={titleId} style={{ margin: '0 0 4px' }}>結帳完成</h3>
        <div style={{ color: 'var(--text-muted)', fontSize: 13, marginBottom: 16 }}>{order.orderNumber}</div>
        <div style={{ fontSize: 28, fontWeight: 700, color: 'var(--accent)', marginBottom: 8 }}>
          ${checkoutDisplayAmount(order.totalAmount)} 元
        </div>
        <div style={{ color: 'var(--text-secondary)', fontSize: 13, marginBottom: 24 }}>
          付款方式：{PAYMENT_LABELS[order.paymentMethod as keyof typeof PAYMENT_LABELS] ?? order.paymentMethod}
        </div>
        <div style={{ display: 'flex', gap: 12 }}>
          <button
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
          </button>
          <button
            type="button"
            data-testid="receipt-next-button"
            onClick={onClose}
            style={{ flex: 1, padding: '14px', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: 'var(--radius-sm)', cursor: 'pointer', fontSize: 15, fontWeight: 700 }}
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
