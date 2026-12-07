import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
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
  const burst = useRef({ hasInput: false, characters: 0, spaces: 0, lastKeyAt: 0 });
  const space = useRef<{ button: HTMLButtonElement; timer?: ReturnType<typeof setTimeout> } | null>(null);
  const resetBurst = useCallback(() => {
    burst.current = { hasInput: false, characters: 0, spaces: 0, lastKeyAt: 0 };
  }, []);
  const cancelSpace = useCallback(() => {
    clearTimeout(space.current?.timer);
    space.current = null;
  }, []);
  const abandonKeys = useCallback(() => {
    cancelSpace();
    resetBurst();
  }, [cancelSpace, resetBurst]);

  useLayoutEffect(() => {
    window.addEventListener('blur', abandonKeys);
    document.addEventListener('visibilitychange', abandonKeys);
    return () => {
      window.removeEventListener('blur', abandonKeys);
      document.removeEventListener('visibilitychange', abandonKeys);
      abandonKeys();
    };
  }, [abandonKeys]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    cancelSpace(); // Any subsequent key disambiguates/cancels the standalone Space.
    if (event.timeStamp - burst.current.lastKeyAt > BARCODE_KEY_GAP_MS) resetBurst();
    const scan = burst.current;
    const key = event.key;
    if (key === 'Enter') {
      if (scan.characters >= BARCODE_MIN_CODE_LENGTH || event.repeat || event.nativeEvent.isComposing) event.preventDefault();
      resetBurst();
    } else if (key === 'Tab' || key === 'Escape') {
      resetBurst();
    } else {
      if (key === ' ') {
        const button = event.target;
        if (!event.defaultPrevented && event.nativeEvent.isTrusted && !event.nativeEvent.isComposing
          && !event.repeat && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey
          && !scan.hasInput && button instanceof HTMLButtonElement && !button.disabled
          && document.activeElement === button) space.current = { button };
        // Space can be the first character of a scan; suppress native button
        // activation until an uninterrupted release and quiet window prove intent.
        event.preventDefault();
      }
      // Same key-length and gap rules as barcodeService: modifiers by themselves
      // don't break the burst. Keep bounded trimmed length, never the actual code.
      if (key.length === 1 && !event.nativeEvent.isComposing) {
        scan.hasInput = true;
        if (key.trim().length === 0) {
          if (scan.characters > 0) scan.spaces = Math.min(scan.spaces + 1, BARCODE_MIN_CODE_LENGTH);
        } else {
          scan.characters = Math.min(scan.characters + scan.spaces + 1, BARCODE_MIN_CODE_LENGTH);
          scan.spaces = 0;
        }
      }
      scan.lastKeyAt = event.timeStamp;
    }
    dialog.onKeyDown(event);
  }

  function onKeyUp(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== ' ') return;
    const handled = event.defaultPrevented;
    event.preventDefault();
    event.stopPropagation();
    const pending = space.current;
    if (!pending || pending.timer !== undefined) return;
    if (handled || !event.nativeEvent.isTrusted || event.nativeEvent.isComposing || event.target !== pending.button) {
      cancelSpace();
      return;
    }
    pending.timer = setTimeout(() => {
      const button = pending.button;
      if (space.current !== pending) return;
      abandonKeys();
      if (document.visibilityState === 'visible' && document.hasFocus() && document.activeElement === button
        && !button.disabled && dialog.overlayRef.current?.contains(button)) button.click();
    }, BARCODE_KEY_GAP_MS + 1);
  }

  return createPortal(
    <div ref={dialog.overlayRef} data-pos-modal="receipt" onKeyDown={onKeyDown} onKeyUp={onKeyUp} onBlur={abandonKeys} onClickCapture={abandonKeys} onPointerDown={event => {
      abandonKeys();
      dialog.onPointerDown(event);
    }} data-testid="receipt-modal" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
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
