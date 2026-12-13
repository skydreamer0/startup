import type { CheckoutIntent } from '../api/checkoutIntents';
import type { PendingCheckout } from '../store/checkoutRecoveryStore';
import type { CSSProperties } from 'react';

const buttonStyle: CSSProperties = { border: '1px solid #ad6e15', borderRadius: 8, background: 'white', minHeight: 44, padding: '8px 12px', fontWeight: 600 };

interface Props {
  pending: PendingCheckout | null;
  error: string | null;
  loading: boolean;
  onQuery: () => void;
  onRetry?: () => void;
  matches?: CheckoutIntent['possibleOriginals'];
  chooseMatch?: (sameSale:boolean,selectedId?:string) => void;
  onLeave?: () => void;
}

export default function CheckoutRecovery({ pending, error, loading, onQuery, onRetry, onLeave, chooseMatch, matches }: Props) {
  if (!pending && !error) return null;
  return (
    <section role="status" aria-live="polite" data-testid="checkout-recovery" style={{ padding: 16, flexShrink: 0, maxHeight: '75dvh', overflowY: 'auto', overflowWrap: 'anywhere', background: '#fff4d6', color: '#572e00', fontSize: 14, lineHeight: 1.5 }}>
      <strong>{!pending ? '無法進行結帳' : pending.status === 'conflict' ? '結帳意圖衝突，請保留紀錄並聯絡管理員' : '尚未確認結帳結果'}</strong>
      <p>{error ?? (pending?.reserved ? '保留交付尚待核對。請查詢原訂單，勿再次收款。' : onRetry ? '購物車已保留。請查詢原訂單，或重送同一意圖。' : '正在查回原訂單。')}</p>
      {pending && <>
        <p>原意圖 {pending.payload.commandId} · {pending.payload.cartItems.length} 項商品</p>
        {pending.reserved && <p>本次 {pending.payload.cartItems[0].quantity} 基本單位 · {pending.payload.expectedAmount} 元</p>}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
          <button type="button" style={buttonStyle} onClick={onQuery} disabled={loading}>查詢原訂單</button>
          {!pending.reserved && onRetry && <button type="button" style={{ ...buttonStyle, opacity: pending.status === 'conflict' ? 0.5 : 1 }} onClick={onRetry} disabled={loading || pending.status === 'conflict'}>重送同一意圖</button>}
          {!pending.reserved && pending.matchingCommandId && chooseMatch && <>
            {(matches?.length ? matches : [{commandId:pending.matchingCommandId,createdAt:'',orderNumber:''}]).map(row => <div key={row.commandId}>
              <span>相符原意圖 {row.commandId} {row.orderNumber} {row.createdAt}</span>
              <button type="button" style={buttonStyle} disabled={loading} onClick={() => chooseMatch(true,row.commandId)}>同一位顧客的同筆交易，查回原單</button>
            </div>)}
            <button type="button" style={buttonStyle} disabled={loading} onClick={() => chooseMatch(false)}>另一筆交易，保留本購物車</button>
          </>}
          {!pending.reserved && onLeave && <button type="button" style={buttonStyle} onClick={onLeave} disabled={loading}>結束此購物車，保留對帳紀錄</button>}
        </div>
      </>}
    </section>
  );
}
