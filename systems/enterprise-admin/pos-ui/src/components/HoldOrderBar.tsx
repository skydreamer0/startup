import { useId, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useOrderDialog } from '../hooks/useOrderDialog';
import { useScannerSafeButtons } from '../hooks/useScannerSafeButtons';
import { isImeKey } from '../lib/ime';
import { humanAmount, splitCartUnits } from '../services/splitTenderAmounts';
import { useCartStore, type HeldCart } from '../store/cartStore';
import type { PosToastMessage } from './PosToast';
import { useCheckoutRecoveryStore } from '../store/checkoutRecoveryStore';
import './OrderDialogs.css';

interface Props {
  expanded: boolean;
  setExpanded: (open: boolean) => void;
  onFeedback: (msg: PosToastMessage) => void;
}

function canEdit(onFeedback: Props['onFeedback']) {
  // Read live state at activation, including transitions before React rerenders.
  if (useCheckoutRecoveryStore.getState().pending) {
    onFeedback({ type: 'warning', message: '結帳結果尚待確認，暫時無法變更掛單' });
    return false;
  }
  return true;
}

export function holdCurrentDraft(onFeedback: Props['onFeedback']) {
  if (!canEdit(onFeedback)) return;
  const before = useCartStore.getState();
  if (before.items.length === 0) {
    onFeedback({ type: 'info', message: '購物車是空的，無法掛單' });
    return;
  }
  before.holdCurrentCart();
  if (useCartStore.getState().draftRevision !== before.draftRevision) {
    onFeedback({ type: 'success', message: '已掛單，購物車已清空' });
  }
}

export default function HoldOrderBar({ expanded, setExpanded, onFeedback }: Props) {
  const heldCarts = useCartStore((state) => state.heldCarts);
  const holdButton = useRef<HTMLButtonElement>(null);
  const listButton = useRef<HTMLButtonElement>(null);

  function currentHeldCart(cart: HeldCart) {
    if (!canEdit(onFeedback)) return null;
    const current = useCartStore.getState().heldCarts.find((held) => held.id === cart.id);
    if (current !== cart) {
      onFeedback({ type: 'info', message: '掛單已變更，請重新選擇' });
      return null;
    }
    return current;
  }

  function handleRecall(cart: HeldCart) {
    const current = currentHeldCart(cart);
    if (!current) return;
    const before = useCartStore.getState();
    before.recallHeldCart(current.id);
    if (useCartStore.getState().draftRevision !== before.draftRevision) {
      setExpanded(false);
      onFeedback({ type: 'success', message: `已叫回「${current.label}」` });
    }
  }

  function handleDelete(cart: HeldCart) {
    const current = currentHeldCart(cart);
    if (!current) return;
    useCartStore.getState().deleteHeldCart(current.id);
    const remaining = useCartStore.getState().heldCarts;
    if (!remaining.some((held) => held.id === current.id)) {
      if (!remaining.length) setExpanded(false);
      onFeedback({ type: 'info', message: `已刪除「${current.label}」` });
    }
  }

  return (
    <div style={{ display: 'flex', gap: 6 }}>
      <button ref={holdButton} type="button" onClick={() => holdCurrentDraft(onFeedback)}
        title="掛單暫存 (F4)" className="pos-topbar-action" style={{ minHeight: 44 }}>
        📋 掛單
      </button>
      {heldCarts.length > 0 && (
        <button ref={listButton} type="button" aria-haspopup="dialog" aria-expanded={expanded}
          onClick={() => setExpanded(true)} className="pos-topbar-action" style={{ minHeight: 44 }}>
          📌 {heldCarts.length} 筆掛單
        </button>
      )}
      {expanded && heldCarts.length > 0 && (
        <HeldOrderDialog carts={heldCarts} onClose={() => setExpanded(false)}
          returnFocus={() => listButton.current ?? holdButton.current}
          onRecall={handleRecall} onDelete={handleDelete} />
      )}
    </div>
  );
}

interface DialogProps {
  carts: HeldCart[];
  onClose: () => void;
  returnFocus: () => HTMLElement | null;
  onRecall: (cart: HeldCart) => void;
  onDelete: (cart: HeldCart) => void;
}

function HeldOrderDialog({ carts, onClose, returnFocus, onRecall, onDelete }: DialogProps) {
  const title = useId();
  const dialog = useOrderDialog(onClose, false, returnFocus, 'dialog');
  const keys = useScannerSafeButtons(dialog.overlayRef);
  // Removing the focused row must not leave keyboard input on the underlying till.
  useLayoutEffect(() => {
    if (document.activeElement === document.body) dialog.dialogRef.current?.focus();
  }, [carts, dialog.dialogRef]);

  // A child of the horizontally scrolling toolbar would be clipped below it.
  return createPortal(
    <div ref={dialog.overlayRef} data-pos-modal="held-orders" className="pos-order-overlay" style={{ zIndex: 2100 }}
      onKeyDown={event => {
        if (isImeKey(event.nativeEvent)) {
          event.stopPropagation();
          if (event.key === 'Enter' || event.key === ' ') event.preventDefault();
          return;
        }
        keys.onKeyDown(event);
        dialog.onKeyDown(event);
      }}
      onKeyUp={keys.onKeyUp} onBlur={keys.abandonKeys} onClickCapture={keys.abandonKeys}
      onPointerDown={event => { keys.abandonKeys(); dialog.onPointerDown(event); }}>
      <div ref={dialog.dialogRef} role="dialog" aria-modal="true" aria-labelledby={title}
        tabIndex={-1} className="pos-order-dialog" style={{ padding: 16 }}>
        <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <h2 id={title} style={{ fontWeight: 700, fontSize: 18 }}>掛單列表</h2>
          <button type="button" className="pos-topbar-action" onClick={dialog.close}>關閉</button>
        </header>
        {carts.map(cart => {
          const units = cart.items.reduce((sum, item) => sum + item.quantity, 0);
          const quote = splitCartUnits(cart.items, cart.orderDiscountAmount);
          const first = cart.items[0]?.product;
          const summary = title + '-' + cart.id;
          return (
            <div key={cart.id} role="group" aria-label={cart.label}
              style={{ borderTop: '1px solid var(--border)', marginTop: 12, paddingTop: 12 }}>
              <div id={summary} style={{ marginBottom: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <strong>{cart.label}</strong>
                  <strong style={{ fontVariantNumeric: 'tabular-nums' }}>{quote ? '$' + humanAmount(quote.total) : '金額待核'}</strong>
                </div>
                <div style={{ fontSize: 14, color: 'var(--text-secondary)', marginTop: 4 }}>
                  <p>{cart.items.length} 品項 · {Number.isSafeInteger(units) ? units : '未知'} 件</p>
                  {first && <p>{cart.items.length > 1 && '首項：'}{first.name} · {first.sku}</p>}
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                <button type="button" aria-describedby={summary} onClick={() => onRecall(cart)}
                  style={{ minWidth: 96, padding: '8px 16px', borderRadius: 'var(--radius-xs)', background: 'var(--accent-hover)', color: 'var(--text-inverse)', fontWeight: 700, cursor: 'pointer' }}>
                  叫回
                </button>
                <button type="button" aria-describedby={summary} onClick={() => onDelete(cart)}
                  style={{ padding: '8px 12px', borderRadius: 'var(--radius-xs)', border: '1px solid var(--border)', color: 'var(--danger)', cursor: 'pointer' }}>
                  刪除
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}
