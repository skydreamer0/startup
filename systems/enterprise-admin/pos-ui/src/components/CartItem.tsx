import { checkoutDisplayAmount } from '../lib/checkoutDisplayAmount';
import { packagedUnits } from '../services/packageCheckout';
import { draftStockLimit } from '../lib/product-stock';
import { useState, useEffect } from 'react';
import { CartItem as CartItemType, useCartStore } from '../store/cartStore';

interface Props {
  item: CartItemType;
}

const DISCOUNT_WARN_THRESHOLD = 20;

export default function CartItem({ item }: Props) {
  const { updateQuantity, removeItem, removePackage, updateItemDiscount } = useCartStore();
  const storeItem = useCartStore((state) =>
    state.items.find((candidate) => candidate.product.id === item.product.id),
  );
  const cur = storeItem ?? item;

  const unitPrice = Number(cur.product.retailPrice);
  const discountedUnit = unitPrice * (1 - cur.discountRate / 100);
  const lineTotal = discountedUnit * cur.quantity;

  const [qtyInput, setQtyInput] = useState(String(cur.quantity));

  useEffect(() => {
    setQtyInput(String(cur.quantity));
  }, [cur.quantity]);

  const boxed = packagedUnits(cur);

  function commitQuantity() {
    const val = parseInt(qtyInput, 10);
    if (isNaN(val) || val <= 0) { setQtyInput(String(cur.quantity)); return; }
    const clamped = Math.max(boxed, Math.min(val, draftStockLimit(cur.product)));
    updateQuantity(cur.product.id, clamped);
    setQtyInput(String(clamped));
  }

  return (
    <div style={{
      padding: '10px 14px',
      marginBottom: 8,
      background: 'var(--bg-card)',
      borderRadius: 'var(--radius-sm)',
      border: '1.5px solid var(--border)',
    }}>
      {/* Name + remove */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 8 }}>
        <span style={{ fontSize: 13, fontWeight: 700, flex: 1, color: 'var(--text-primary)', lineHeight: 1.3, paddingRight: 8, minWidth: 0, overflowWrap: 'anywhere' }}>
          {cur.product.name}
        </span>
        <button
          type="button"
          aria-label={`移除 ${cur.product.name}`}
          onClick={() => removeItem(cur.product.id)}
          style={{ background: '#FEE2E2', border: 'none', color: '#DC2626', cursor: 'pointer', fontSize: 13, lineHeight: 1, borderRadius: 8, width: 44, height: 44, minWidth: 44, minHeight: 44, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
        >
          ×
        </button>
      </div>

      {!!cur.packages?.length && <div>
        {cur.packages.map(pack => <p key={pack.revisionId}>
          {pack.label}（第 {pack.revision} 版）× {pack.count} 包（每包 {pack.unitsPerPackage} 單位）
          <button type="button" onClick={() => removePackage(cur.product.id,pack.revisionId)}>移除一包 {pack.label}（第 {pack.revision} 版）</button>
        </p>)}
        <p>散裝 {cur.quantity - boxed} 單位</p>
      </div>}
      {/* Qty controls + line total */}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <button
          type="button"
          aria-label="減少數量"
          disabled={boxed > 0 && cur.quantity === boxed}
          onClick={() => updateQuantity(cur.product.id, cur.quantity - 1)}
          style={{ width: 44, height: 44, minWidth: 44, minHeight: 44, flexShrink: 0, border: '1.5px solid var(--border)', borderRadius: 10, cursor: 'pointer', background: 'var(--bg-app)', fontSize: 15, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)' }}
        >
          −
        </button>
        <input
          aria-label="商品數量"
          type="number"
          min={Math.max(1,boxed)}
          max={draftStockLimit(cur.product)}
          value={qtyInput}
          onChange={(e) => setQtyInput(e.target.value)}
          onBlur={commitQuantity}
          onKeyDown={(e) => { if (e.key === 'Enter') commitQuantity(); }}
          style={{ width: 44, minWidth: 44, minHeight: 44, flexShrink: 0, textAlign: 'center', fontSize: 14, fontWeight: 700, border: '1.5px solid var(--border)', borderRadius: 10, padding: '4px', background: 'var(--bg-app)', color: 'var(--text-primary)' }}
        />
        <button
          type="button"
          aria-label="增加數量"
          onClick={() => updateQuantity(cur.product.id, Math.min(cur.quantity + 1, draftStockLimit(cur.product)))}
          style={{ width: 44, height: 44, minWidth: 44, minHeight: 44, flexShrink: 0, border: '1.5px solid var(--border)', borderRadius: 10, cursor: 'pointer', background: 'var(--bg-app)', fontSize: 15, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)' }}
        >
          +
        </button>
        <span style={{ fontSize: 11, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>@${checkoutDisplayAmount(cur.product.retailPrice)}</span>
        <span style={{ marginLeft: 'auto', fontWeight: 800, fontSize: 15, color: 'var(--accent)', whiteSpace: 'nowrap' }}>
          ${checkoutDisplayAmount(lineTotal)}
        </span>
      </div>

      {/* Discount row */}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 8 }}>
        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>折扣</span>
        <input
          type="text"
          aria-label="商品折扣百分比"
          inputMode="numeric"
          value={cur.discountRate === 0 ? '' : cur.discountRate}
          onChange={(e) => {
            const v = Number(e.target.value);
            updateItemDiscount(cur.product.id, isNaN(v) ? 0 : Math.min(Math.max(v, 0), 100));
          }}
          placeholder="0"
          style={{ width: 44, minWidth: 44, minHeight: 44, flexShrink: 0, padding: '3px 6px', border: `1.5px solid ${cur.discountRate >= DISCOUNT_WARN_THRESHOLD ? 'var(--warning)' : 'var(--border)'}`, borderRadius: 8, fontSize: 11, textAlign: 'center', background: 'var(--bg-app)' }}
        />
        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>%</span>
        {cur.discountRate > 0 && (
          <span style={{ fontSize: 11, color: 'var(--danger)', marginLeft: 2 }}>
            −${checkoutDisplayAmount(unitPrice * (cur.discountRate / 100) * cur.quantity)}
          </span>
        )}
        {cur.discountRate >= DISCOUNT_WARN_THRESHOLD && (
          <span style={{ fontSize: 10, color: 'var(--warning)', fontWeight: 700, whiteSpace: 'nowrap', background: 'var(--warning-bg)', padding: '1px 6px', borderRadius: 999 }}>高折扣</span>
        )}
      </div>
    </div>
  );
}
