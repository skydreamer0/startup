import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { PosRecommendation } from '@pharmasaas/types';
import { lookupProduct } from '../api/productLookup';
import type { PosToastMessage } from '../components/PosToast';
import { parseLookupProducts } from '../lib/product-stock';
import { useCartStore } from '../store/cartStore';
import { useCheckoutRecoveryStore } from '../store/checkoutRecoveryStore';

export function useRecommendationStock(scope: string | null, shiftId: string | undefined, blocked: boolean, notify: (toast: PosToastMessage) => void) {
  const request = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(false);
  const cancel = useCallback(() => {
    request.current?.abort();
    request.current = null;
    setChecking(false);
  }, []);

  useLayoutEffect(() => {
    // Invalidate even if the operator later switches back to the same member or draft.
    const stopCart = useCartStore.subscribe((cart, previous) => {
      if (cart.draftScope !== previous.draftScope || cart.draftRevision !== previous.draftRevision
          || cart.customerId !== previous.customerId || cart.currentSalesStaffId !== previous.currentSalesStaffId) cancel();
    });
    const stopRecovery = useCheckoutRecoveryStore.subscribe((next, previous) => {
      if (next.pending || next.scope !== previous.scope) cancel();
    });
    return () => { stopCart(); stopRecovery(); request.current?.abort(); request.current = null; };
  }, [cancel]);
  useLayoutEffect(cancel, [scope, shiftId, blocked, cancel]);

  async function add(recommendation: PosRecommendation) {
    const recovery = useCheckoutRecoveryStore.getState();
    const cart = useCartStore.getState();
    if (request.current || blocked || !shiftId || !scope || scope !== cart.draftScope || scope !== recovery.scope || recovery.pending) return;
    const token = localStorage.getItem('pos_accessToken');
    if (!token) return;
    const controller = new AbortController();
    request.current = controller;
    setChecking(true);
    const current = () => request.current === controller && localStorage.getItem('pos_accessToken') === token
      && useCheckoutRecoveryStore.getState().scope === scope && useCartStore.getState().draftScope === scope;
    try {
      const response = await lookupProduct(recommendation.sku, controller.signal);
      if (!current()) return;
      const rows = parseLookupProducts(response.data.data);
      const product = rows[0];
      if (rows.length !== 1 || product.id !== recommendation.productId || product.sku !== recommendation.sku) {
        notify({ type: 'warning', message: '推薦商品與目前 SKU 對照不符，請從商品清單重新核對。' });
        return;
      }
      if (product.eligibleReleasedQuantity === undefined) {
        notify({ type: 'warning', message: '查詢未提供可出庫量，請從商品清單核對。' });
        return;
      }
      const added = useCartStore.getState().addItem(product);
      notify(added ? { type: 'success', message: `已加入推薦商品：${product.name}` }
        : { type: 'warning', message: `未增加數量，請核對購物車與可出庫量：${product.name}` });
    } catch {
      if (current()) notify({ type: 'warning', message: '無法核對推薦商品庫存，請重新查詢。' });
    } finally {
      if (request.current === controller) { request.current = null; setChecking(false); }
    }
  }
  return { add, cancel, checking };
}
