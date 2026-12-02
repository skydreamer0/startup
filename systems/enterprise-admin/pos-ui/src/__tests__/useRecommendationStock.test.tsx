import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PosRecommendation } from '@pharmasaas/types';
import { useRecommendationStock } from '../hooks/useRecommendationStock';
import { useCartStore } from '../store/cartStore';
import { useCheckoutRecoveryStore } from '../store/checkoutRecoveryStore';

const request = vi.hoisted(() => vi.fn());
vi.mock('../api/productLookup', () => ({ lookupProduct: request }));
const scope = 'test-store:test-user';
const rec: PosRecommendation = { productId: 'product', sku: 'EXACT', name: '推薦', stockQuantity: 9, retailPrice: 12, reason: 'HOT_SELLER' };
const actual = { id: 'product', sku: 'EXACT', name: '商品', stockQuantity: 9, retailPrice: '20', eligibleReleasedQuantity: 1 };
const reply = (data: unknown) => ({ data: { success: true, data } });

function setup() {
  const notify = vi.fn();
  const initialProps: { shift?: string; blocked: boolean } = { shift: 'shift-A', blocked: false };
  const hook = renderHook(({ shift, blocked }) => useRecommendationStock(scope, shift, blocked, notify), { initialProps });
  return { ...hook, notify, add: () => act(() => hook.result.current.add(rec)) };
}

beforeEach(() => {
  request.mockReset();
  localStorage.setItem('pos_accessToken', 'synthetic-session');
  useCheckoutRecoveryStore.setState({ scope, pending: null });
  useCartStore.setState({ draftScope: scope, draftRevision: 0, items: [], selectedCustomer: null, customerId: null, currentSalesStaffId: null });
});
afterEach(() => localStorage.clear());

describe('adding a POS recommendation', () => {
  it('uses the current SKU and product stock, price and identity for a product outside the page', async () => {
    const ui = setup();
    request.mockResolvedValue(reply([actual]));
    await ui.add(); await ui.add();
    expect(request).toHaveBeenCalledWith(rec.sku, expect.any(AbortSignal));
    expect(useCartStore.getState().items).toEqual([{ product: actual, quantity: 1, discountRate: 0 }]);
    expect(ui.notify).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'warning' }));
  });

  it.each([
    ['quarantine or expired-only', [{ ...actual, eligibleReleasedQuantity: 0 }]],
    ['legacy server without released quantity', [{ ...actual, eligibleReleasedQuantity: undefined }]],
    ['wrong SKU', [{ ...actual, sku: 'OTHER' }]],
    ['wrong ID', [{ ...actual, id: 'other' }]],
    ['ambiguous', [actual, actual]], ['missing', []], ['malformed', [{ ...actual, stockQuantity: -1 }]],
  ])('preserves the draft for %s', async (_, rows) => {
    const ui = setup();
    request.mockResolvedValue(reply(rows));
    await ui.add();
    expect(useCartStore.getState().items).toEqual([]);
    expect(ui.notify).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'warning' }));
  });

  it.each(['cancel', 'user', 'token', 'new draft', 'member', 'staff', 'dialog', 'closed shift', 'replacement shift', 'unmount'])('ignores the late reply after %s', async reason => {
    const ui = setup();
    let resolve!: (value: unknown) => void;
    request.mockImplementation(() => new Promise(done => { resolve = done; }));
    let waiting!: Promise<void>;
    act(() => { waiting = ui.result.current.add(rec); });
    act(() => { void ui.result.current.add(rec); });
    expect(request).toHaveBeenCalledTimes(1);
    act(() => {
      if (reason === 'cancel') ui.result.current.cancel();
      if (reason === 'user') useCheckoutRecoveryStore.setState({ scope: 'different-store:clerk' });
      if (reason === 'token') localStorage.setItem('pos_accessToken', 'changed-session');
      if (reason === 'new draft') useCartStore.getState().clearCart();
      if (reason === 'member') useCartStore.setState({ customerId: 'other-member' });
      if (reason === 'staff') useCartStore.getState().setSalesStaff('other-clerk');
      if (reason === 'dialog') ui.rerender({ shift: 'shift-A', blocked: true });
      if (reason === 'closed shift') ui.rerender({ shift: undefined, blocked: true });
      if (reason === 'replacement shift') ui.rerender({ shift: 'shift-B', blocked: false });
      if (reason === 'unmount') ui.unmount();
    });
    await act(async () => { resolve(reply([actual])); await waiting; });
    expect(useCartStore.getState().items).toEqual([]);
    expect(ui.notify).not.toHaveBeenCalled();
  });
});
