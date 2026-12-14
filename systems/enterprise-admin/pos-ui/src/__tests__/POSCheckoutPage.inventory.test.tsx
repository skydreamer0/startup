import { webcrypto } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosHeaders, type AxiosResponse } from 'axios';
import type { ApiSuccess } from '@pharmasaas/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import POSCheckoutPage from '../pages/POSCheckoutPage';
import { posApi } from '../api/pos';
import { useBarcodeScanner } from '../hooks/useBarcodeScanner';
import { useCartStore } from '../store/cartStore';
import { useCheckoutRecoveryStore } from '../store/checkoutRecoveryStore';
import { checkoutPayloadHash } from '../services/checkoutPayloadHash';

vi.mock('../api/pos', () => ({ posApi: {
  getCheckoutContext: vi.fn(), checkout: vi.fn(), getCheckoutCommand: vi.fn(),
  getCategories: vi.fn(), getStaff: vi.fn(), getProducts: vi.fn(), getHotRecommendations: vi.fn(),
  getRecommendations: vi.fn(), getReorderForecast: vi.fn(),
  getTodayOrders: vi.fn(), refundOrder: vi.fn(),
} }));
vi.mock('../hooks/useShift', () => ({ useShift: () => ({
  activeShift: { id: 'shift-1', staff: { id: 'cashier-1', fullName: 'Synthetic cashier' } },
}) }));
vi.mock('../hooks/useBarcodeScanner', () => ({ useBarcodeScanner: vi.fn() }));
vi.mock('../hooks/useCustomerDisplay', () => ({ useCustomerDisplay: vi.fn(), openCustomerDisplay: vi.fn() }));
vi.mock('../components/OfflineStatus', () => ({ default: () => null }));
vi.mock('../components/PrinterStatus', () => ({ default: () => null }));
vi.mock('../components/CustomerLookupPanel', () => ({ default: () => null }));
vi.mock('../components/CartPanel', () => ({ default: ({ onCheckout }: { onCheckout: () => void }) =>
  <button onClick={onCheckout}>開始結帳</button>,
}));
vi.mock('../components/PaymentModal', () => ({ default: ({ onConfirm, onClose }: { onConfirm: () => void; onClose: () => void }) =>
  <><button onClick={onConfirm}>確認結帳</button><button onClick={onClose}>取消付款</button></>,
}));
vi.mock('../components/ReceiptModal', () => ({ default: () => <div>已確認的收據</div> }));

const scope = 'tenant-1:cashier-1';
const otherScope = 'tenant-2:cashier-2';
const product = { id: 'product-1', name: 'Synthetic product', sku: 'SYNTHETIC', retailPrice: 100, stockQuantity: 3 };
const checkoutResult = { id: 'order-1', orderNumber: 'SYNTHETIC-1', totalAmount: '100', paymentMethod: 'CASH', items: [{ productId: product.id, quantity: 1, unitPrice: '100', finalUnitPrice: '100' }] };
const order = { ...checkoutResult, status: 'completed', discountAmount: 0, createdAt: '2026-10-08T12:00:00Z', items: [{ id: 'item-1', productId: product.id, product: { id: product.id, name: product.name, sku: product.sku }, quantity: 1, unitPrice: '100', finalUnitPrice: '100' }] };
const productKey = (keyScope = scope, search = '', category: string | null = null) => ['pos-products', keyScope, search, category];
const todayOrdersKey = (keyScope: string) => ['pos-today-orders', keyScope, 'shift-1', new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)];
const clients: QueryClient[] = [];

function response<T>(data: T): AxiosResponse<ApiSuccess<T>> {
  return {
    data: { success: true, data },
    status: 200,
    statusText: 'OK',
    headers: new AxiosHeaders(),
    config: { headers: new AxiosHeaders() },
  };
}
function renderPage(client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })) {
  if (!clients.includes(client)) clients.push(client);
  const view = render(<QueryClientProvider client={client}><POSCheckoutPage /></QueryClientProvider>);
  return { client, ...view };
}
async function checkout() {
  fireEvent.click(screen.getByRole('button', { name: '開始結帳' }));
  const confirm = await screen.findByRole('button', { name: '確認結帳' });
  await act(async () => { fireEvent.click(confirm); });
}
async function openRefund() {
  fireEvent.click(screen.getByRole('button', { name: '📋 訂單 (F7)' }));
  fireEvent.click(await screen.findByText(order.orderNumber));
  fireEvent.click(screen.getByRole('button', { name: '退款此訂單' }));
  expect(screen.getByText(/此操作只登記退款，不會增加庫存/)).toBeInTheDocument();
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.resetAllMocks(); localStorage.clear(); vi.stubGlobal('crypto', webcrypto);
  vi.mocked(useBarcodeScanner).mockReturnValue(vi.fn());
  useCheckoutRecoveryStore.setState({ scope: null, pending: null });
  useCartStore.setState({ items: [{ product, quantity: 1, discountRate: 0 }], orderDiscountAmount: 0, orderDiscountNote: '', paymentMethod: 'CASH', currentSalesStaffId: 'cashier-1', heldCarts: [], draftScope: null, customerId: null, selectedCustomer: null });
  vi.mocked(posApi.getCheckoutContext).mockResolvedValue(response({ tenantId: 'tenant-1', userId: 'cashier-1' }) as Awaited<ReturnType<typeof posApi.getCheckoutContext>>);
  vi.mocked(posApi.getCategories).mockResolvedValue(response([]));
  vi.mocked(posApi.getStaff).mockResolvedValue(response([]));
  vi.mocked(posApi.getProducts).mockResolvedValue(response([product]) as Awaited<ReturnType<typeof posApi.getProducts>>);
  vi.mocked(posApi.getHotRecommendations).mockResolvedValue(response([]));
  vi.mocked(posApi.getReorderForecast).mockResolvedValue(response([]));
  vi.mocked(posApi.checkout).mockResolvedValue(response(checkoutResult) as Awaited<ReturnType<typeof posApi.checkout>>);
  vi.mocked(posApi.getTodayOrders).mockResolvedValue(response([order]) as Awaited<ReturnType<typeof posApi.getTodayOrders>>);
  vi.mocked(posApi.refundOrder).mockResolvedValue(response({ ...order, status: 'refunded' }) as Awaited<ReturnType<typeof posApi.refundOrder>>);
});
afterEach(() => { cleanup(); clients.splice(0).forEach((client) => client.clear()); vi.unstubAllGlobals(); });

// jsdom has one document here. Mutate its storage first, then emulate the
// notification a second document on the same origin would receive.
function notifyStorage(key: string | null, oldValue: string | null = null, newValue: string | null = null) {
  window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue, storageArea: localStorage }));
}

describe('cashier changes and advisory permissions', () => {
  it.each(['storage', 'focus', 'pageshow', 'notice-only', 'revoked'])('isolates the page and keeps an unresolved receipt on %s', async (change) => {
    localStorage.setItem('pos_accessToken', 'initial');
    const pending = deferred<Awaited<ReturnType<typeof posApi.checkout>>>();
    vi.mocked(posApi.checkout).mockImplementationOnce(() => pending.promise);
    const { client } = renderPage();
    await screen.findByText('帳面 3 件');
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' })); });
    await checkout();
    const key = `pos-checkout-intent-v1:${scope}`;
    await waitFor(() => expect(localStorage.getItem(key)).not.toBeNull());
    const original = localStorage.getItem(key);
    act(() => {
      if (change === 'storage') {
        // Both writes happened before this tab received the queued notifications.
        localStorage.setItem('pos_accessToken', 'other');
        localStorage.setItem('pos_accessToken', 'initial');
        notifyStorage('pos_accessToken', 'initial', 'other');
        notifyStorage('pos_accessToken', 'other', 'initial');
      } else if (change === 'revoked') {
        window.dispatchEvent(new Event('pos:checkout-access-lost'));
      } else if (change === 'notice-only') {
        // A notification by itself cannot establish which bytes still exist.
        notifyStorage(null);
      } else {
        localStorage.setItem('pos_accessToken', 'other');
        window.dispatchEvent(new Event(change));
      }
    });
    expect(await screen.findByRole('heading', { name: '請重新確認登入身分' })).toBeInTheDocument();
    expect(screen.queryByText('帳面 3 件')).not.toBeInTheDocument();
    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(useCheckoutRecoveryStore.getState().scope).toBeNull();
    expect(useCartStore.getState().draftScope).toBeNull();
    await act(async () => pending.resolve(response(checkoutResult) as Awaited<ReturnType<typeof posApi.checkout>>));
    expect(screen.queryByText('已確認的收據')).not.toBeInTheDocument();
    expect(localStorage.getItem(key)).toBe(original);
    expect(posApi.checkout).toHaveBeenCalledTimes(1);
  });

  it('keeps the original after Admin sign-out, POS sign-out and an authenticated return', async () => {
    const key = `pos-checkout-intent-v1:${scope}`;
    const other = `pos-checkout-intent-v1:${otherScope}`;
    localStorage.setItem('pos_accessToken', 'initial');
    localStorage.setItem('accessToken', 'synthetic-admin');
    localStorage.setItem('refreshToken', 'synthetic-refresh');
    localStorage.setItem(other, 'unrelated frozen bytes');
    vi.mocked(posApi.checkout).mockRejectedValueOnce(new Error('Lost response'));
    const first = renderPage();
    await screen.findByText('帳面 3 件');
    await checkout();
    await waitFor(() => expect(useCheckoutRecoveryStore.getState().pending?.status).toBe('unknown'));
    const payload = vi.mocked(posApi.checkout).mock.calls[0][0];
    const original = localStorage.getItem(key);
    expect(original).toContain(payload.commandId);

    act(() => {
      for (const field of ['accessToken', 'refreshToken']) {
        const previous = localStorage.getItem(field);
        localStorage.removeItem(field);
        notifyStorage(field, previous);
      }
    });
    expect(localStorage.getItem('accessToken')).toBeNull();
    expect(localStorage.getItem('refreshToken')).toBeNull();
    expect(localStorage.getItem('pos_accessToken')).toBe('initial');
    expect(screen.getByRole('button', { name: '查詢原訂單' })).toBeEnabled();
    expect(localStorage.getItem(key)).toBe(original);
    expect(localStorage.getItem(other)).toBe('unrelated frozen bytes');
    act(() => {
      localStorage.removeItem('pos_accessToken');
      notifyStorage('pos_accessToken', 'initial');
    });
    await screen.findByRole('heading', { name: '請重新確認登入身分' });
    expect(localStorage.getItem('pos_accessToken')).toBeNull();
    expect(localStorage.getItem(key)).toBe(original);
    expect(first.client.getQueryCache().getAll()).toHaveLength(0);
    expect(useCheckoutRecoveryStore.getState().pending).toBeNull();
    expect(screen.queryByRole('button', { name: '重送同一意圖' })).toBeNull();
    first.unmount();

    localStorage.setItem('pos_accessToken', 'same-cashier-again');
    renderPage();
    const lookup = await screen.findByRole('button', { name: '查詢原訂單' });
    expect(useCheckoutRecoveryStore.getState().pending).toMatchObject({ payload, status: 'unknown' });
    expect(posApi.getCheckoutCommand).not.toHaveBeenCalled();
    expect(posApi.checkout).toHaveBeenCalledTimes(1);
    vi.mocked(posApi.getCheckoutCommand).mockResolvedValueOnce(response({
      commandId: payload.commandId, status: 'SUCCEEDED', payloadHash: await checkoutPayloadHash(payload), result: checkoutResult,
    }) as Awaited<ReturnType<typeof posApi.getCheckoutCommand>>);
    fireEvent.click(lookup);
    await screen.findByText('已確認的收據');
    expect(posApi.getCheckoutCommand).toHaveBeenCalledTimes(1);
    expect(posApi.getCheckoutCommand).toHaveBeenCalledWith(payload.commandId);
    expect(posApi.checkout).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(key)).toBeNull();
    expect(localStorage.getItem(other)).toBe('unrelated frozen bytes');
    expect(localStorage.getItem('pos_accessToken')).toBe('same-cashier-again');
  });

  it.each(['storage', 'focus'])('cannot restore erased commands after a real storage clear and %s', async (trigger) => {
    const key = `pos-checkout-intent-v1:${scope}`;
    localStorage.setItem('pos_accessToken', 'initial');
    localStorage.setItem('accessToken', 'synthetic-admin');
    const sale = deferred<Awaited<ReturnType<typeof posApi.checkout>>>();
    vi.mocked(posApi.checkout).mockReturnValueOnce(sale.promise);
    const first = renderPage();
    await screen.findByText('帳面 3 件');
    await checkout();
    await waitFor(() => expect(posApi.checkout).toHaveBeenCalledTimes(1));
    expect(localStorage.getItem(key)).toContain(vi.mocked(posApi.checkout).mock.calls[0][0].commandId);

    act(() => {
      localStorage.clear();
      // The writing document does not receive its own storage event.
      if (trigger === 'storage') notifyStorage(null);
      else window.dispatchEvent(new Event('focus'));
    });
    await screen.findByRole('heading', { name: '請重新確認登入身分' });
    expect(screen.getByText(/瀏覽器已清除交易紀錄.*勿重新結帳/)).toBeInTheDocument();
    expect(localStorage.length).toBe(0);
    expect(first.client.getQueryCache().getAll()).toHaveLength(0);
    expect(useCheckoutRecoveryStore.getState()).toMatchObject({ scope: null, pending: null });
    expect(useCartStore.getState().items).toHaveLength(0);
    await act(async () => {
      if (trigger === 'storage') sale.resolve(response(checkoutResult) as Awaited<ReturnType<typeof posApi.checkout>>);
      else sale.reject(new Error('Lost response after clear'));
    });
    expect(screen.queryByText('已確認的收據')).toBeNull();
    expect(localStorage.length).toBe(0);
    first.unmount();

    localStorage.setItem('pos_accessToken', 'same-cashier-again');
    renderPage();
    await screen.findByText('帳面 3 件');
    expect(useCheckoutRecoveryStore.getState()).toMatchObject({ scope, pending: null });
    expect(localStorage.getItem(key)).toBeNull();
    expect(screen.queryByRole('button', { name: '查詢原訂單' })).toBeNull();
    expect(screen.queryByRole('button', { name: '重送同一意圖' })).toBeNull();
    expect(posApi.getCheckoutCommand).not.toHaveBeenCalled();
    expect(posApi.checkout).toHaveBeenCalledTimes(1);
  });

  it('does not take a slot another tab filled after this page loaded, even before notification', async () => {
    const key = `pos-checkout-intent-v1:${scope}`;
    renderPage();
    await screen.findByText('帳面 3 件');
    localStorage.setItem(key, 'other tab owns these bytes');
    await checkout();
    await screen.findByText(/無法保存結帳意圖，尚未送出/);
    expect(posApi.checkout).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBe('other tab owns these bytes');
    expect(useCartStore.getState().items).toHaveLength(1);
  });

  it.each(['notice first', 'late success', 'lost response'])('never overwrites a newer sale in the same slot on %s', async (sequence) => {
    const key = `pos-checkout-intent-v1:${scope}`;
    const sale = deferred<Awaited<ReturnType<typeof posApi.checkout>>>();
    vi.mocked(posApi.checkout).mockReturnValueOnce(sale.promise);
    const first = renderPage();
    await screen.findByText('帳面 3 件');
    await checkout();
    await waitFor(() => expect(posApi.checkout).toHaveBeenCalledTimes(1));
    const original = localStorage.getItem(key);
    if (!original) throw Error('Missing initial frozen intent');
    const saved = JSON.parse(original);
    const later = { ...saved.payload, commandId: crypto.randomUUID() };
    const replacement = JSON.stringify({ ...saved, payload: later, status: 'unknown' });
    // Another tab confirmed the first order, then opened a different sale.
    localStorage.removeItem(key);
    localStorage.setItem(key, replacement);
    const publish = () => {
      notifyStorage(key, original);
      notifyStorage(key, null, replacement);
    };
    if (sequence === 'notice first') act(publish);
    await act(async () => {
      if (sequence === 'lost response') sale.reject(new Error('Lost original response'));
      else sale.resolve(response(checkoutResult) as Awaited<ReturnType<typeof posApi.checkout>>);
    });
    expect(localStorage.getItem(key)).toBe(replacement);
    expect(screen.queryByText('已確認的收據')).toBeNull();
    if (sequence !== 'notice first') act(publish);
    await screen.findByText(/其他分頁已變更登入或交易/);
    expect(screen.queryByRole('button', { name: '重送同一意圖' })).toBeNull();
    expect(screen.getByRole('button', { name: '開始結帳' })).toBeDisabled();
    first.unmount();

    renderPage();
    await screen.findByRole('button', { name: '查詢原訂單' });
    expect(useCheckoutRecoveryStore.getState().pending).toMatchObject({ status: 'unknown', payload: later });
    expect(localStorage.getItem(key)).toBe(replacement);
    expect(posApi.checkout).toHaveBeenCalledTimes(1);
    expect(posApi.getCheckoutCommand).not.toHaveBeenCalled();
  });

  it.each([401, 403])('hides both previous advisory snapshots after %i until authorized again', async (status) => {
    const forecast = response([{ productId: product.id, name: 'Forecast fixture', sku: 'F', stockQuantity: 3,
      safetyStock: 4, dailySalesVelocity: 2, estimatedDaysUntilStockout: 1.5, urgency: 'THIS_WEEK' as const }]);
    const suggested = response([{ productId: product.id, name: 'Suggested fixture', sku: 'S', stockQuantity: 3,
      retailPrice: 20, lastPurchasedAt: '2026-12-01T00:00:00Z', daysSincePurchase: 12, reason: 'REPLENISHMENT_DUE' as const }]);
    const denied = { response: { status } };
    const offline = new Error('offline');
    vi.mocked(posApi.getReorderForecast).mockResolvedValue(forecast as Awaited<ReturnType<typeof posApi.getReorderForecast>>)
      .mockResolvedValueOnce(forecast as Awaited<ReturnType<typeof posApi.getReorderForecast>>)
      .mockRejectedValueOnce(offline).mockRejectedValueOnce(denied).mockRejectedValueOnce(offline);
    vi.mocked(posApi.getHotRecommendations).mockResolvedValue(suggested as Awaited<ReturnType<typeof posApi.getHotRecommendations>>)
      .mockResolvedValueOnce(suggested as Awaited<ReturnType<typeof posApi.getHotRecommendations>>)
      .mockRejectedValueOnce(offline).mockRejectedValueOnce(denied).mockRejectedValueOnce(offline);
    const { client } = renderPage();
    const badge = () => screen.queryByRole('button', { name: /Reorder forecast/ });
    const chip = () => screen.queryByRole('button', { name: 'Add Suggested fixture' });
    const refresh = async () => {
      await act(async () => {
        for (const key of ['pos-reorder-forecast','pos-recommendations']) {
          await client.invalidateQueries({ queryKey: [key, scope] });
        }
      });
    };
    await waitFor(() => { expect(badge()).toBeInTheDocument(); expect(chip()).toBeInTheDocument(); });
    await refresh();
    await screen.findByText(/顯示資訊可能已過期/);
    expect(badge()).toBeInTheDocument();
    expect(chip()).toBeInTheDocument();
    await refresh();
    await screen.findByText(/部分推薦或補貨資料無權查看/);
    expect(badge()).toBeNull();
    expect(chip()).toBeNull();
    expect(client.getQueryData(['pos-reorder-forecast', scope])).toBeNull();
    expect(client.getQueryData(['pos-recommendations', scope, undefined])).toBeNull();
    await refresh();
    await screen.findByText(/顯示資訊可能已過期/);
    expect(badge()).toBeNull();
    expect(chip()).toBeNull();
    await refresh();
    await waitFor(() => { expect(badge()).toBeInTheDocument(); expect(chip()).toBeInTheDocument(); });
    expect(screen.queryByText(/部分推薦或補貨資料無權查看/)).toBeNull();
  });
});

describe('POS inventory refresh after confirmed mutations (synthetic API, real query cache)', () => {
  const planUnavailable = { isAxiosError: true, response: { status: 403, data: { error: { code: 'PLAN_UPGRADE_REQUIRED' } } } };

  it('removes cached optional forecasts on plan denial while keeping the current catalog usable', async () => {
    const key = ['pos-reorder-forecast', scope];
    vi.mocked(posApi.getReorderForecast).mockResolvedValue(response([{
      productId: product.id, name: product.name, sku: product.sku, stockQuantity: 3, safetyStock: 1,
      dailySalesVelocity: 1, estimatedDaysUntilStockout: 3, urgency: 'SOON',
    }]));
    const { client } = renderPage();
    await screen.findByRole('button', { name: /reorder forecast/i });
    vi.mocked(posApi.getReorderForecast).mockRejectedValue(planUnavailable);
    await act(async () => { await client.invalidateQueries({ queryKey: key }); });
    await waitFor(() => expect(screen.queryByRole('button', { name: /reorder forecast/i })).not.toBeInTheDocument());
    expect(client.getQueryData(key)).toEqual([]);
    expect(screen.queryByText(/商品或庫存資料更新失敗/)).not.toBeInTheDocument();
    expect(screen.getByTestId('product-card-' + product.id)).toBeVisible();

    vi.mocked(posApi.getProducts).mockRejectedValue(planUnavailable);
    await act(async () => { await client.invalidateQueries({ queryKey: ['pos-products', scope] }); });
    expect(await screen.findByRole('alert')).toHaveTextContent('商品或庫存資料更新失敗');
  });

  it.each([
    ['forecast forbidden without a plan code', 'getReorderForecast', { isAxiosError: true, response: { status: 403 } }],
    ['forecast server error', 'getReorderForecast', { isAxiosError: true, response: { status: 500 } }],
    ['forecast network error', 'getReorderForecast', new Error('Network unavailable')],
    ['recommendations denied', 'getHotRecommendations', planUnavailable],
  ] as const)('preserves the read failure warning for %s', async (_name, reader, error) => {
    vi.mocked(posApi[reader]).mockRejectedValue(error);
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('商品或庫存資料更新失敗');
    expect(screen.getByRole('button', { name: '重新整理庫存' })).toBeEnabled();
  });

  it('refetches confirmed checkout stock and invalidates every same-scope search/category cache only', async () => {
    const { client } = renderPage();
    expect(await screen.findByText('帳面 3 件')).toBeInTheDocument();
    const variants = [productKey(scope, 'vitamin'), productKey(scope, '', 'category-1'), productKey(scope, 'vitamin', 'category-1')];
    variants.forEach((key) => client.setQueryData(key, [product]));
    client.setQueryData(productKey(otherScope), [product]);
    vi.mocked(posApi.getProducts).mockResolvedValue(response([{ ...product, stockQuantity: 2 }]) as Awaited<ReturnType<typeof posApi.getProducts>>);

    await checkout();

    expect(await screen.findByText('帳面 2 件')).toBeInTheDocument();
    expect(screen.getByText('已確認的收據')).toBeInTheDocument();
    variants.forEach((key) => expect(client.getQueryState(key)?.isInvalidated).toBe(true));
    expect(client.getQueryState(productKey(otherScope))?.isInvalidated).toBe(false);
    expect(useCartStore.getState().items).toHaveLength(0);
    expect(useCheckoutRecoveryStore.getState().pending).toBeNull();
    expect(posApi.getHotRecommendations).toHaveBeenCalledTimes(2);
    expect(posApi.getReorderForecast).toHaveBeenCalledTimes(2);
    fireEvent.change(screen.getByTestId('product-search-input'), { target: { value: 'vitamin' } });
    await waitFor(() => expect(posApi.getProducts).toHaveBeenCalledWith('vitamin', undefined));
    await waitFor(() => expect(client.getQueryData(productKey(scope, 'vitamin'))).toEqual([{ ...product, stockQuantity: 2 }]));
  });

  it('removes a sold-out product using the server response, without estimating stock locally', async () => {
    renderPage(); await screen.findByText('帳面 3 件');
    vi.mocked(posApi.getProducts).mockResolvedValue(response([]));
    await checkout();
    expect(await screen.findByText('沒有符合條件的商品')).toBeInTheDocument();
    expect(screen.queryByTestId('product-card-product-1')).not.toBeInTheDocument();
  });

  it.each([
    ['unknown transport', new Error('Lost response'), 'unknown'],
    ['rejected checkout', { response: { status: 400 } }, 'unknown'],
    ['conflicting command', { response: { status: 409 } }, 'conflict'],
  ])('does not refresh or claim success after %s', async (_name, failure, status) => {
    vi.mocked(posApi.checkout).mockRejectedValue(failure);
    const { client } = renderPage(); await screen.findByText('帳面 3 件');
    await checkout();
    await waitFor(() => expect(useCheckoutRecoveryStore.getState().pending?.status).toBe(status));
    expect(posApi.getProducts).toHaveBeenCalledTimes(1);
    expect(client.getQueryState(productKey())?.isInvalidated).toBe(false);
    expect(screen.queryByText('已確認的收據')).not.toBeInTheDocument();
    expect(screen.queryByText('結帳完成')).not.toBeInTheDocument();
    expect(useCartStore.getState().items).toHaveLength(1);
    expect(localStorage.getItem(`pos-checkout-intent-v1:${scope}`)).not.toBeNull();
  });

  it.each(['query', 'replay'] as const)('refreshes stock only after the frozen command is confirmed by %s', async (mode) => {
    vi.mocked(posApi.checkout).mockRejectedValueOnce(new Error('Lost response'));
    renderPage(); await screen.findByText('帳面 3 件');
    await checkout();
    await waitFor(() => expect(useCheckoutRecoveryStore.getState().pending?.status).toBe('unknown'));
    const payload = vi.mocked(posApi.checkout).mock.calls[0][0];
    expect(posApi.getProducts).toHaveBeenCalledTimes(1);
    vi.mocked(posApi.getProducts).mockResolvedValue(response([{ ...product, stockQuantity: 1 }]) as Awaited<ReturnType<typeof posApi.getProducts>>);
    if (mode === 'query') {
      vi.mocked(posApi.getCheckoutCommand).mockResolvedValue(response({ commandId: payload.commandId, status: 'SUCCEEDED', payloadHash: await checkoutPayloadHash(payload), result: checkoutResult }) as Awaited<ReturnType<typeof posApi.getCheckoutCommand>>);
      fireEvent.click(screen.getByRole('button', { name: '查詢原訂單' }));
    } else {
      fireEvent.click(screen.getByRole('button', { name: '重送同一意圖' }));
    }
    expect(await screen.findByText('帳面 1 件')).toBeInTheDocument();
    expect(screen.getByText('已確認的收據')).toBeInTheDocument();
    expect(useCheckoutRecoveryStore.getState().pending).toBeNull();
    if (mode === 'replay') expect(vi.mocked(posApi.checkout).mock.calls[1][0]).toEqual(payload);
    else expect(posApi.getCheckoutCommand).toHaveBeenCalledWith(payload.commandId);
  });

  it.each(['UNKNOWN', 'mismatched hash', 'known conflict'] as const)('keeps %s lookup frozen without refreshing inventory', async (outcome) => {
    vi.mocked(posApi.checkout).mockRejectedValueOnce(outcome === 'known conflict' ? { response: { status: 409 } } : new Error('Lost response'));
    renderPage(); await screen.findByText('帳面 3 件');
    await checkout();
    await waitFor(() => expect(useCheckoutRecoveryStore.getState().pending?.status).toBe(outcome === 'known conflict' ? 'conflict' : 'unknown'));
    const payload = vi.mocked(posApi.checkout).mock.calls[0][0];
    vi.mocked(posApi.getCheckoutCommand).mockResolvedValue(response(outcome === 'UNKNOWN'
      ? { commandId: payload.commandId, status: 'UNKNOWN' }
      : { commandId: payload.commandId, status: 'SUCCEEDED', payloadHash: outcome === 'mismatched hash' ? 'different' : await checkoutPayloadHash(payload), result: checkoutResult }) as Awaited<ReturnType<typeof posApi.getCheckoutCommand>>);
    fireEvent.click(screen.getByRole('button', { name: '查詢原訂單' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '查詢原訂單' })).toBeEnabled());
    expect(posApi.getProducts).toHaveBeenCalledTimes(1);
    expect(useCheckoutRecoveryStore.getState().pending?.payload).toEqual(payload);
    expect(useCartStore.getState().items).toHaveLength(1);
    expect(screen.queryByText('已確認的收據')).not.toBeInTheDocument();
  });

  it('refreshes a late confirmed sale without clearing a newer cart', async () => {
    const sale = deferred<Awaited<ReturnType<typeof posApi.checkout>>>();
    vi.mocked(posApi.checkout).mockReturnValue(sale.promise);
    renderPage(); await screen.findByText('帳面 3 件');
    await checkout();
    act(() => { useCartStore.setState({ items: [{ product, quantity: 2, discountRate: 0 }], orderDiscountNote: 'new draft' }); });
    vi.mocked(posApi.getProducts).mockResolvedValue(response([{ ...product, stockQuantity: 2 }]) as Awaited<ReturnType<typeof posApi.getProducts>>);
    await act(async () => { sale.resolve(response(checkoutResult) as Awaited<ReturnType<typeof posApi.checkout>>); });
    await screen.findByText('帳面 2 件');
    expect(useCartStore.getState().items[0].quantity).toBe(2);
    expect(useCartStore.getState().orderDiscountNote).toBe('new draft');
    expect(useCheckoutRecoveryStore.getState().pending).toBeNull();
  });

  it('does not load cached tenant stock or fetch products before authenticated context is known', async () => {
    const context = deferred<Awaited<ReturnType<typeof posApi.getCheckoutContext>>>();
    vi.mocked(posApi.getCheckoutContext).mockReturnValue(context.promise);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    client.setQueryData(productKey(otherScope), [{ ...product, name: 'Other tenant private product' }]);
    renderPage(client);
    expect(posApi.getProducts).not.toHaveBeenCalled();
    expect(screen.queryByText('Other tenant private product')).not.toBeInTheDocument();
    await act(async () => { context.resolve(response({ tenantId: 'tenant-1', userId: 'cashier-1' }) as Awaited<ReturnType<typeof posApi.getCheckoutContext>>); });
    await screen.findByText('帳面 3 件');
    expect(client.getQueryData(productKey())).toEqual([product]);
  });

  it('does not refresh or clear a replacement pending intent when an older command returns', async () => {
    const sale = deferred<Awaited<ReturnType<typeof posApi.checkout>>>();
    vi.mocked(posApi.checkout).mockReturnValue(sale.promise);
    renderPage(); await screen.findByText('帳面 3 件');
    await checkout();
    const original = useCheckoutRecoveryStore.getState().pending!;
    if (original.reserved) throw Error('Expected ordinary cart checkout');
    const replacement = { ...original, payload: { ...original.payload, commandId: 'replacement-command' } };
    act(() => { useCheckoutRecoveryStore.setState({ pending: replacement }); });
    await act(async () => { sale.resolve(response(checkoutResult) as Awaited<ReturnType<typeof posApi.checkout>>); });
    expect(useCheckoutRecoveryStore.getState().pending).toEqual(replacement);
    expect(useCartStore.getState().items).toHaveLength(1);
    expect(posApi.getProducts).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('已確認的收據')).not.toBeInTheDocument();
  });

  it('ignores an old tenant checkout success after reauthentication without refreshing the new tenant', async () => {
    const sale = deferred<Awaited<ReturnType<typeof posApi.checkout>>>();
    vi.mocked(posApi.checkout).mockReturnValue(sale.promise);
    const oldPage = renderPage(); await screen.findByText('帳面 3 件');
    await checkout();
    const oldIntent = localStorage.getItem(`pos-checkout-intent-v1:${scope}`);
    oldPage.unmount();
    vi.mocked(posApi.getCheckoutContext).mockResolvedValue(response({ tenantId: 'tenant-2', userId: 'cashier-2' }) as Awaited<ReturnType<typeof posApi.getCheckoutContext>>);
    vi.mocked(posApi.getProducts).mockResolvedValue(response([{ ...product, name: 'Tenant two product', stockQuantity: 8 }]) as Awaited<ReturnType<typeof posApi.getProducts>>);
    renderPage(oldPage.client); await screen.findByText('帳面 8 件');
    expect(screen.queryByText('Synthetic product')).not.toBeInTheDocument();
    const fetches = vi.mocked(posApi.getProducts).mock.calls.length;
    await act(async () => { sale.resolve(response(checkoutResult) as Awaited<ReturnType<typeof posApi.checkout>>); });
    expect(posApi.getProducts).toHaveBeenCalledTimes(fetches);
    expect(oldPage.client.getQueryState(productKey(otherScope))?.isInvalidated).toBe(false);
    expect(screen.queryByText('已確認的收據')).not.toBeInTheDocument();
    expect(localStorage.getItem(`pos-checkout-intent-v1:${scope}`)).toBe(oldIntent);
  });

  it('refreshes successful refund stock and orders without adding inventory or touching a pending checkout', async () => {
    const refund = deferred<Awaited<ReturnType<typeof posApi.refundOrder>>>();
    vi.mocked(posApi.refundOrder).mockReturnValue(refund.promise);
    const { client } = renderPage(); await screen.findByText('帳面 3 件');
    client.setQueryData(productKey(scope, 'vitamin', 'category-1'), [product]);
    client.setQueryData(productKey(otherScope), [product]);
    client.setQueryData(todayOrdersKey(otherScope), [order]);
    await openRefund();
    fireEvent.click(screen.getByRole('button', { name: '確認退款' }));
    const draft = { items: useCartStore.getState().items, paymentMethod: 'CASH' as const, orderDiscountAmount: 0, orderDiscountNote: '', currentSalesStaffId: 'cashier-1' };
    act(() => { useCheckoutRecoveryStore.getState().prepare({ commandId: 'new-pending-command', cartItems: [{ productId: product.id, quantity: 1, discountRate: 0 }], shiftId: 'shift-1', paymentMethod: 'CASH', orderDiscountAmount: 0 }, draft); });
    const pending = useCheckoutRecoveryStore.getState().pending;
    await act(async () => { refund.resolve(response({ ...order, status: 'refunded' }) as Awaited<ReturnType<typeof posApi.refundOrder>>); });
    expect(await screen.findByText('退款已登記，庫存不變')).toBeInTheDocument();
    await waitFor(() => expect(posApi.getProducts).toHaveBeenCalledTimes(2));
    expect(within(screen.getByTestId('product-card-product-1')).getByText('帳面 3 件')).toBeInTheDocument();
    expect(client.getQueryState(productKey(scope, 'vitamin', 'category-1'))?.isInvalidated).toBe(true);
    expect(client.getQueryState(todayOrdersKey(scope))).toBeUndefined();
    expect(client.getQueryState(productKey(otherScope))?.isInvalidated).toBe(false);
    expect(client.getQueryState(todayOrdersKey(otherScope))?.isInvalidated).toBe(false);
    expect(useCheckoutRecoveryStore.getState().pending).toEqual(pending);
    expect(useCartStore.getState().items).toEqual(draft.items);
  });

  it.each([new Error('Lost response'), { response: { status: 400 } }, { response: { status: 409 } }])('requires a new order read after an unverified legacy refund without repeating the post: %j', async (failure) => {
    vi.mocked(posApi.refundOrder).mockRejectedValue(failure);
    const { client } = renderPage(); await screen.findByText('帳面 3 件');
    await openRefund();
    fireEvent.click(screen.getByRole('button', { name: '確認退款' }));
    expect(await screen.findByText('未能核對退款結果，請先重查原單，勿重複登記。')).toBeInTheDocument();
    expect(screen.queryByText('退款已登記，庫存不變')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '確認退款' })).toBeNull();
    expect(posApi.getProducts).toHaveBeenCalledTimes(1);
    expect(client.getQueryState(productKey())?.isInvalidated).toBe(false);
    expect(client.getQueryState(todayOrdersKey(scope))).toBeUndefined();
    vi.mocked(posApi.getTodayOrders).mockResolvedValueOnce(
      response([{ ...order, status: 'refunded', paymentStatus: 'paid' }]) as Awaited<ReturnType<typeof posApi.getTodayOrders>>,
    );
    fireEvent.click(screen.getByRole('button', { name: '📋 訂單 (F7)' }));
    fireEvent.click(await screen.findByText(order.orderNumber));
    expect(posApi.getTodayOrders).toHaveBeenCalledTimes(2);
    expect(screen.getByText('本機已登記退款')).toBeVisible();
    expect(screen.getByText(/若為混合付款，請逐筆核對/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '退款此訂單' })).toBeNull();
    expect(posApi.refundOrder).toHaveBeenCalledTimes(1);
    expect(useCartStore.getState().items).toHaveLength(1);
  });

  it('marks only the old tenant refund cache stale without refetching through a new login', async () => {
    const refund = deferred<Awaited<ReturnType<typeof posApi.refundOrder>>>();
    vi.mocked(posApi.refundOrder).mockReturnValue(refund.promise);
    const oldPage = renderPage(); await screen.findByText('帳面 3 件');
    await openRefund(); fireEvent.click(screen.getByRole('button', { name: '確認退款' }));
    oldPage.unmount();
    vi.mocked(posApi.getCheckoutContext).mockResolvedValue(response({ tenantId: 'tenant-2', userId: 'cashier-2' }) as Awaited<ReturnType<typeof posApi.getCheckoutContext>>);
    vi.mocked(posApi.getProducts).mockResolvedValue(response([{ ...product, stockQuantity: 8 }]) as Awaited<ReturnType<typeof posApi.getProducts>>);
    renderPage(oldPage.client); await screen.findByText('帳面 8 件');
    const fetches = vi.mocked(posApi.getProducts).mock.calls.length;
    await act(async () => { refund.resolve(response({ ...order, status: 'refunded' }) as Awaited<ReturnType<typeof posApi.refundOrder>>); });
    expect(posApi.getProducts).toHaveBeenCalledTimes(fetches);
    expect(oldPage.client.getQueryState(productKey())?.isInvalidated).toBe(true);
    expect(oldPage.client.getQueryState(productKey(otherScope))?.isInvalidated).toBe(false);
    expect(screen.queryByText('退款已登記，庫存不變')).not.toBeInTheDocument();
  });

  it.each(['checkout', 'refund'] as const)('warns on stock refetch failure after confirmed %s without undoing success, and supports retry', async (action) => {
    renderPage(); await screen.findByText('帳面 3 件');
    vi.mocked(posApi.getProducts).mockRejectedValue(new Error('Stock fetch unavailable'));
    if (action === 'checkout') await checkout();
    else { await openRefund(); fireEvent.click(screen.getByRole('button', { name: '確認退款' })); }
    expect(await screen.findByRole('alert')).toHaveTextContent('顯示資訊可能已過期');
    expect(screen.getByText(action === 'checkout' ? '已確認的收據' : '退款已登記，庫存不變')).toBeInTheDocument();
    expect(useCheckoutRecoveryStore.getState().pending).toBeNull();
    expect(useCartStore.getState().items).toHaveLength(action === 'checkout' ? 0 : 1);
    expect(screen.queryByText('未能核對退款結果，請先重查原單，勿重複登記。')).not.toBeInTheDocument();
    vi.mocked(posApi.getProducts).mockResolvedValue(response([{ ...product, stockQuantity: action === 'checkout' ? 2 : 3 }]) as Awaited<ReturnType<typeof posApi.getProducts>>);
    fireEvent.click(screen.getByRole('button', { name: '重新整理庫存' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByText(action === 'checkout' ? '帳面 2 件' : '帳面 3 件')).toBeInTheDocument();
  });
});

describe('POS independent category navigation (synthetic API, real query cache)', () => {
  const categories = [{ id: 'pain', name: '止痛用品' }, { id: 'cold', name: '感冒用品' }, { id: 'empty', name: '空分類' }];
  const categoryNav = () => within(screen.getByRole('navigation', { name: '商品分類' }));

  it('keeps every category after search, empty results and repeated category selections', async () => {
    vi.mocked(posApi.getCategories).mockResolvedValue(response(categories));
    renderPage();
    await screen.findByRole('button', { name: '止痛用品' });
    vi.mocked(posApi.getProducts).mockResolvedValue(response([]));
    fireEvent.change(screen.getByTestId('product-search-input'), { target: { value: 'no-match' } });
    await waitFor(() => expect(posApi.getProducts).toHaveBeenLastCalledWith('no-match', undefined));
    for (const category of categories) {
      fireEvent.click(categoryNav().getByRole('button', { name: category.name }));
      await waitFor(() => expect(posApi.getProducts).toHaveBeenLastCalledWith('no-match', category.id));
      categories.forEach(({ name }) => expect(categoryNav().getByRole('button', { name })).toBeVisible());
      expect(categoryNav().getByRole('button', { name: category.name })).toHaveAttribute('aria-pressed', 'true');
    }
    const productCallsBeforeAll = vi.mocked(posApi.getProducts).mock.calls.length;
    fireEvent.click(categoryNav().getByRole('button', { name: '全部' }));
    expect(categoryNav().getByRole('button', { name: '全部' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('product-search-input')).toHaveValue('no-match');
    expect(await screen.findByText('沒有符合條件的商品')).toBeInTheDocument();
    categories.forEach(({ name }) => expect(categoryNav().getByRole('button', { name })).toBeVisible());
    // The All/search key is still fresh; returning to it should reuse its cache.
    expect(posApi.getProducts).toHaveBeenCalledTimes(productCallsBeforeAll);
    expect(posApi.getCategories).toHaveBeenCalledTimes(1);
  });

  it('keeps All usable while categories load and distinguishes an empty category list', async () => {
    const pendingCategories = deferred<Awaited<ReturnType<typeof posApi.getCategories>>>();
    vi.mocked(posApi.getCategories).mockReturnValue(pendingCategories.promise);
    renderPage();
    expect(await screen.findByText('分類載入中...')).toBeInTheDocument();
    expect(categoryNav().getByRole('button', { name: '全部' })).toBeEnabled();
    expect(screen.queryByText('尚無商品分類，可使用全部商品與搜尋。')).not.toBeInTheDocument();
    await act(async () => pendingCategories.resolve(response([])));
    expect(await screen.findByText('尚無商品分類，可使用全部商品與搜尋。')).toBeInTheDocument();
    expect(screen.queryByText('分類載入中...')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重新載入分類' })).not.toBeInTheDocument();
  });

  it('shows failed initial load separately from empty or stale data and retries without clearing search', async () => {
    vi.mocked(posApi.getCategories).mockRejectedValue({ isAxiosError: true, response: { status: 500 } });
    renderPage();
    const retry = await screen.findByRole('button', { name: '重新載入分類' });
    expect(screen.getByText(/分類載入失敗/)).toBeInTheDocument();
    expect(screen.queryByText(/分類資訊可能已過期/)).not.toBeInTheDocument();
    expect(screen.queryByText('尚無商品分類，可使用全部商品與搜尋。')).not.toBeInTheDocument();
    expect(categoryNav().getByRole('button', { name: '全部' })).toBeEnabled();
    fireEvent.change(screen.getByTestId('product-search-input'), { target: { value: 'vitamin' } });
    vi.mocked(posApi.getCategories).mockResolvedValue(response(categories));
    fireEvent.click(retry);
    expect(await screen.findByRole('button', { name: '感冒用品' })).toBeInTheDocument();
    expect(screen.getByTestId('product-search-input')).toHaveValue('vitamin');
    expect(screen.queryByText(/分類載入失敗/)).not.toBeInTheDocument();
  });

  it('distinguishes forbidden access from an empty list or temporary failure', async () => {
    vi.mocked(posApi.getCategories).mockRejectedValue({ isAxiosError: true, response: { status: 403 } });
    renderPage();
    expect(await screen.findByText('沒有讀取商品分類的權限，請聯絡管理員確認 POS 權限。')).toBeInTheDocument();
    expect(screen.queryByText(/分類資訊可能已過期/)).not.toBeInTheDocument();
    expect(screen.queryByText('尚無商品分類，可使用全部商品與搜尋。')).not.toBeInTheDocument();
    expect(screen.queryByText(/分類載入失敗/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新載入分類' })).toBeEnabled();
  });

  it('ignores a slow old product response after a newer category selection without altering the cart', async () => {
    vi.mocked(posApi.getCategories).mockResolvedValue(response(categories));
    renderPage();
    await screen.findByRole('button', { name: '止痛用品' });
    const originalCart = useCartStore.getState().items;
    const slow = deferred<Awaited<ReturnType<typeof posApi.getProducts>>>();
    vi.mocked(posApi.getProducts).mockImplementation((_q, category) => category === 'pain'
      ? slow.promise : Promise.resolve(response([])));
    fireEvent.click(categoryNav().getByRole('button', { name: '止痛用品' }));
    await waitFor(() => expect(posApi.getProducts).toHaveBeenLastCalledWith(undefined, 'pain'));
    fireEvent.click(categoryNav().getByRole('button', { name: '感冒用品' }));
    await waitFor(() => expect(posApi.getProducts).toHaveBeenLastCalledWith(undefined, 'cold'));
    expect(await screen.findByText('沒有符合條件的商品')).toBeInTheDocument();
    await act(async () => slow.resolve(response([{ ...product, name: '過時搜尋結果' }])));
    expect(screen.queryByText('過時搜尋結果')).not.toBeInTheDocument();
    categories.forEach(({ name }) => expect(categoryNav().getByRole('button', { name })).toBeVisible());
    expect(useCartStore.getState().items).toEqual(originalCart);
    expect(posApi.checkout).not.toHaveBeenCalled();
  });

  it.each([
    { status: 403, cachedCategories: categories },
    { status: 500, cachedCategories: categories },
    { status: 403, cachedCategories: [] },
    { status: 500, cachedCategories: [] },
  ])('marks cached category data as stale after $status, including an empty snapshot: $cachedCategories', async ({ status, cachedCategories }) => {
    vi.mocked(posApi.getCategories).mockResolvedValue(response(cachedCategories));
    const { client } = renderPage();
    await waitFor(() => expect(client.getQueryState(['pos-categories', scope])?.status).toBe('success'));
    vi.mocked(posApi.getCategories).mockRejectedValue({ isAxiosError: true, response: { status } });
    await act(async () => { await client.invalidateQueries({ queryKey: ['pos-categories', scope] }); });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(status === 403 ? '沒有讀取商品分類的權限' : '分類載入失敗');
    expect(alert).toHaveTextContent('分類資訊可能已過期');
    expect(screen.queryByText('尚無商品分類，可使用全部商品與搜尋。')).not.toBeInTheDocument();
    cachedCategories.forEach(({ name }) => expect(categoryNav().getByRole('button', { name })).toBeVisible());
    expect(categoryNav().getByRole('button', { name: '全部' })).toBeEnabled();
    expect(client.getQueryData(['pos-categories', scope])).toEqual(cachedCategories);

    vi.mocked(posApi.getCategories).mockResolvedValue(response(cachedCategories));
    fireEvent.click(within(alert).getByRole('button', { name: '重新載入分類' }));
    await waitFor(() => expect(screen.queryByText(/分類資訊可能已過期/)).not.toBeInTheDocument());
    expect(client.getQueryState(['pos-categories', scope])?.status).toBe('success');
    expect(screen.queryByRole('button', { name: '重新載入分類' })).not.toBeInTheDocument();
    expect(posApi.getCategories).toHaveBeenCalledTimes(3);
  });

  it('uses a scope-specific category cache and ignores another tenant category list', async () => {
    vi.mocked(posApi.getCategories).mockResolvedValue(response(categories));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    client.setQueryData(['pos-categories', otherScope], [{ id: 'foreign', name: '另一門店分類' }]);
    renderPage(client);
    await screen.findByRole('button', { name: '止痛用品' });
    expect(screen.queryByRole('button', { name: '另一門店分類' })).not.toBeInTheDocument();
    expect(client.getQueryData(['pos-categories', scope])).toEqual(categories);
  });

  it('does not fetch categories or show a cached tenant list before authenticated context is known', async () => {
    const context = deferred<Awaited<ReturnType<typeof posApi.getCheckoutContext>>>();
    vi.mocked(posApi.getCheckoutContext).mockReturnValue(context.promise);
    vi.mocked(posApi.getCategories).mockResolvedValue(response(categories));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    client.setQueryData(['pos-categories', otherScope], [{ id: 'foreign', name: '另一門店分類' }]);
    renderPage(client);

    expect(posApi.getCategories).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '另一門店分類' })).not.toBeInTheDocument();
    expect(screen.queryByText('尚無商品分類，可使用全部商品與搜尋。')).not.toBeInTheDocument();
    expect(categoryNav().getByRole('button', { name: '全部' })).toBeDisabled();

    await act(async () => { context.resolve(response({ tenantId: 'tenant-1', userId: 'cashier-1' })); });
    await screen.findByRole('button', { name: '止痛用品' });
    expect(categoryNav().getByRole('button', { name: '全部' })).toBeEnabled();
    expect(posApi.getCategories).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(['pos-categories', scope])).toEqual(categories);
    expect(client.getQueryData(['pos-categories', otherScope])).toEqual([{ id: 'foreign', name: '另一門店分類' }]);
  });

  it.each(['success', 'failure'] as const)('ignores a slow old category %s after reauthentication on the same query client', async (outcome) => {
    const oldCategories = deferred<Awaited<ReturnType<typeof posApi.getCategories>>>();
    vi.mocked(posApi.getCategories).mockReturnValueOnce(oldCategories.promise);
    const oldPage = renderPage();
    await screen.findByText('分類載入中...');
    await waitFor(() => expect(posApi.getCategories).toHaveBeenCalledTimes(1));
    oldPage.unmount();

    const newCategories = [{ id: 'pain', name: '新門店分類' }];
    vi.mocked(posApi.getCheckoutContext).mockResolvedValue(response({ tenantId: 'tenant-2', userId: 'cashier-2' }));
    vi.mocked(posApi.getCategories).mockResolvedValue(response(newCategories));
    renderPage(oldPage.client);
    await screen.findByRole('button', { name: '新門店分類' });
    expect(useCartStore.getState().items).toHaveLength(0);
    act(() => { useCartStore.setState({ items: [{ product: { ...product, id: 'new-tenant-product' }, quantity: 2, discountRate: 0 }] }); });
    fireEvent.click(categoryNav().getByRole('button', { name: '新門店分類' }));
    fireEvent.change(screen.getByTestId('product-search-input'), { target: { value: 'new-tenant-search' } });
    await waitFor(() => expect(posApi.getProducts).toHaveBeenLastCalledWith('new-tenant-search', 'pain'));
    const currentCart = useCartStore.getState().items;

    await act(async () => {
      if (outcome === 'success') oldCategories.resolve(response(categories));
      else oldCategories.reject(new Error('Old tenant category failure'));
    });
    await waitFor(() => expect(oldPage.client.getQueryState(['pos-categories', scope])?.status)
      .toBe(outcome === 'success' ? 'success' : 'error'));

    expect(categoryNav().getByRole('button', { name: '新門店分類' })).toHaveAttribute('aria-pressed', 'true');
    categories.forEach(({ name }) => expect(categoryNav().queryByRole('button', { name })).not.toBeInTheDocument());
    expect(screen.queryByText(/分類載入失敗/)).not.toBeInTheDocument();
    expect(screen.queryByText('分類載入中...')).not.toBeInTheDocument();
    expect(screen.getByTestId('product-search-input')).toHaveValue('new-tenant-search');
    expect(oldPage.client.getQueryData(['pos-categories', otherScope])).toEqual(newCategories);
    expect(posApi.getCategories).toHaveBeenCalledTimes(2);
    expect(useCartStore.getState().items).toEqual(currentCart);
    expect(posApi.checkout).not.toHaveBeenCalled();
    expect(posApi.refundOrder).not.toHaveBeenCalled();
  });

  it('recovers a failed category refresh with one pending retry while preserving search, selection and the cart', async () => {
    vi.mocked(posApi.getCategories).mockResolvedValue(response(categories));
    const { client } = renderPage();
    await screen.findByRole('button', { name: '止痛用品' });
    fireEvent.click(categoryNav().getByRole('button', { name: '止痛用品' }));
    fireEvent.change(screen.getByTestId('product-search-input'), { target: { value: 'SYNTHETIC' } });
    await waitFor(() => expect(posApi.getProducts).toHaveBeenLastCalledWith('SYNTHETIC', 'pain'));
    const originalCart = useCartStore.getState().items;
    const productCalls = vi.mocked(posApi.getProducts).mock.calls.length;
    vi.mocked(posApi.getCategories).mockRejectedValueOnce({ isAxiosError: true, response: { status: 500 } });
    await act(async () => { await client.invalidateQueries({ queryKey: ['pos-categories', scope] }); });
    expect(await screen.findByText(/分類載入失敗/)).toBeInTheDocument();
    expect(screen.queryByText('尚無商品分類，可使用全部商品與搜尋。')).not.toBeInTheDocument();

    const retryResponse = deferred<Awaited<ReturnType<typeof posApi.getCategories>>>();
    vi.mocked(posApi.getCategories).mockReturnValueOnce(retryResponse.promise);
    const retry = screen.getByRole('button', { name: '重新載入分類' });
    fireEvent.click(retry);
    await waitFor(() => expect(retry).toBeDisabled());
    fireEvent.click(retry);
    expect(posApi.getCategories).toHaveBeenCalledTimes(3);
    categories.forEach(({ name }) => expect(categoryNav().getByRole('button', { name })).toBeVisible());
    expect(categoryNav().getByRole('button', { name: '止痛用品' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('product-search-input')).toHaveValue('SYNTHETIC');
    expect(useCartStore.getState().items).toEqual(originalCart);

    await act(async () => { retryResponse.resolve(response(categories)); });
    await waitFor(() => expect(screen.queryByText(/分類載入失敗/)).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: '重新載入分類' })).not.toBeInTheDocument();
    expect(categoryNav().getByRole('button', { name: '止痛用品' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('product-search-input')).toHaveValue('SYNTHETIC');
    expect(useCartStore.getState().items).toEqual(originalCart);
    expect(posApi.getProducts).toHaveBeenCalledTimes(productCalls);
    expect(posApi.checkout).not.toHaveBeenCalled();
    expect(posApi.refundOrder).not.toHaveBeenCalled();
    expect(useCheckoutRecoveryStore.getState().pending).toBeNull();
  });
});

describe('POS scanner page wiring (hook mocked; hook safety tested separately)', () => {
  it('blocks background scans while payment or order lookup is open and restores the flag after cancel', async () => {
    renderPage();
    await screen.findByText('帳面 3 件');
    const scannerOptions = () => vi.mocked(useBarcodeScanner).mock.calls[vi.mocked(useBarcodeScanner).mock.calls.length - 1]?.[6];
    expect(scannerOptions()?.blocked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '開始結帳' }));
    expect(scannerOptions()?.blocked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '取消付款' }));
    expect(scannerOptions()?.blocked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '📋 訂單 (F7)' }));
    expect(scannerOptions()?.blocked).toBe(true);
    expect(posApi.checkout).not.toHaveBeenCalled();
  });

  it('renders hook-owned lookup feedback and explicit candidate selection without page-level cart mutation', async () => {
    renderPage();
    await screen.findByText('帳面 3 件');
    const scan = vi.mocked(useBarcodeScanner).mock.calls[vi.mocked(useBarcodeScanner).mock.calls.length - 1]!;
    const select = vi.fn();
    const dismiss = vi.fn();
    const originalCart = useCartStore.getState().items;
    act(() => {
      scan[6]?.onStatus?.({ kind: 'loading', message: '查詢 SKU 中' });
      scan[5]?.({ code: product.sku, products: [product], select, dismiss });
    });
    expect(screen.getByText('查詢 SKU 中')).toBeInTheDocument();
    const candidates = within(screen.getByRole('region', { name: '掃碼候選商品' }));
    fireEvent.click(candidates.getByRole('button', { name: /Synthetic product/ }));
    expect(select).toHaveBeenCalledWith(product.id);
    expect(useCartStore.getState().items).toEqual(originalCart);
    fireEvent.click(candidates.getByRole('button', { name: '取消選擇' }));
    expect(dismiss).toHaveBeenCalledOnce();
    act(() => { scan[5]?.(null); scan[6]?.onStatus?.(null); });
    expect(screen.queryByRole('region', { name: '掃碼候選商品' })).not.toBeInTheDocument();
    expect(screen.queryByText('查詢 SKU 中')).not.toBeInTheDocument();
    expect(posApi.checkout).not.toHaveBeenCalled();
  });
});


describe('order/refund keyboard handoff (real dialogs; synthetic transport)', () => {
  it('returns cancellation focus to the surviving order toolbar with zero refund submissions', async () => {
    renderPage(); await screen.findByText('帳面 3 件');
    const opener = screen.getByRole('button', { name: '📋 訂單 (F7)' });
    fireEvent.click(opener);
    fireEvent.click(await screen.findByRole('button', { name: `展開訂單 ${order.orderNumber}` }));
    fireEvent.click(screen.getByRole('button', { name: '退款此訂單' }));
    const dialog = screen.getByRole('dialog', { name: '登記退款' });
    fireEvent.keyDown(within(dialog).getByLabelText('退款原因（選填）'), { key: 'Escape' });
    await waitFor(() => expect(opener).toHaveFocus());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument(); expect(posApi.refundOrder).not.toHaveBeenCalled(); expect(posApi.checkout).not.toHaveBeenCalled();
    expect(useCartStore.getState().items).toHaveLength(1);
  });
  it('pending refund owns Escape/backdrop/F7 until its real parent handler settles once', async () => {
    const pending = deferred<Awaited<ReturnType<typeof posApi.refundOrder>>>();
    vi.mocked(posApi.refundOrder).mockReturnValue(pending.promise);
    renderPage(); await screen.findByText('帳面 3 件'); await openRefund();
    fireEvent.change(screen.getByLabelText('退款原因（選填）'), { target: { value: '合成退款' } });
    fireEvent.click(screen.getByRole('button', { name: '確認退款' }));
    const dialog = screen.getByRole('dialog', { name: '登記退款' }); expect(dialog).toHaveAttribute('aria-busy','true');
    for (const key of ['Escape','F7','F4','Enter']) fireEvent.keyDown(dialog, { key });
    fireEvent.keyDown(window, { key: 'F7' }); fireEvent.click(dialog.parentElement!);
    expect(screen.getByRole('dialog',{name:'登記退款'})).toBeVisible(); expect(screen.queryByRole('dialog',{name:'今日訂單'})).not.toBeInTheDocument();
    expect(posApi.refundOrder).toHaveBeenCalledTimes(1); expect(posApi.refundOrder).toHaveBeenCalledWith(order.id,'合成退款'); expect(posApi.checkout).not.toHaveBeenCalled();
    await act(async () => pending.resolve(response({ ...order, status:'refunded' }) as Awaited<ReturnType<typeof posApi.refundOrder>>));
    await waitFor(() => expect(screen.getByRole('button', { name:'📋 訂單 (F7)' })).toHaveFocus());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument(); expect(useCartStore.getState().items).toHaveLength(1);
  });
});
