import { webcrypto } from 'node:crypto';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosHeaders, type AxiosResponse } from 'axios';
import type { ActiveShift, ApiSuccess, PosProduct } from '@pharmasaas/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import POSCheckoutPage from '../pages/POSCheckoutPage';
import PaymentModal from '../components/PaymentModal';
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router-dom';
import { posApi } from '../api/pos';
import { lookupProduct } from '../api/productLookup';
import { useCartStore } from '../store/cartStore';
import { useCheckoutRecoveryStore } from '../store/checkoutRecoveryStore';

// Actual page, useShift, useCheckout, scanner, dialog, other modals and cart.
// Only service adapters and unrelated hardware/display widgets are synthetic.
vi.mock('../api/pos', () => ({ posApi: {
  getCheckoutContext: vi.fn(), checkout: vi.fn(), getCheckoutCommand: vi.fn(),
  getActiveShift: vi.fn(), closeShift: vi.fn(), openShift: vi.fn(), getShiftReport: vi.fn(),
  getCategories: vi.fn(), getStaff: vi.fn(), getProducts: vi.fn(), getHotRecommendations: vi.fn(),
  getRecommendations: vi.fn(), getReorderForecast: vi.fn(), getTodayOrders: vi.fn(), refundOrder: vi.fn(),
} }));
vi.mock('../api/productLookup', () => ({ lookupProduct: vi.fn() }));
vi.mock('../hooks/useCustomerDisplay', () => ({ useCustomerDisplay: vi.fn(), openCustomerDisplay: vi.fn() }));
vi.mock('../components/OfflineStatus', () => ({ default: () => null }));
vi.mock('../components/PrinterStatus', () => ({ default: () => null }));

const product: PosProduct = { id: 'synthetic-product', name: '合成商品', sku: '4711234', retailPrice: 100, stockQuantity: 5 };
const shift: ActiveShift = { id: 'synthetic-shift', status: 'OPEN', openedAt: '2026-10-09T00:00:00Z', staff: { id: 'synthetic-cashier', fullName: '合成收銀員' } };
const items = [{ product, quantity: 2, discountRate: 0 }];
let client: QueryClient;
function response<T>(data: T): AxiosResponse<ApiSuccess<T>> {
  return { data: { success: true, data }, status: 200, statusText: 'OK', headers: new AxiosHeaders(), config: { headers: new AxiosHeaders() } };
}
function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
beforeEach(() => {
  vi.resetAllMocks(); localStorage.clear(); vi.stubGlobal('crypto', webcrypto);
  useCheckoutRecoveryStore.setState({ scope: null, pending: null });
  useCartStore.setState({ items, orderDiscountAmount: 0, orderDiscountNote: '', paymentMethod: 'CASH', currentSalesStaffId: shift.staff.id, heldCarts: [] });
  vi.mocked(posApi.getCheckoutContext).mockResolvedValue(response({ tenantId: 'synthetic-tenant', userId: shift.staff.id }));
  vi.mocked(posApi.getActiveShift).mockResolvedValue(response(shift));
  vi.mocked(posApi.getCategories).mockResolvedValue(response([]));
  vi.mocked(posApi.getStaff).mockResolvedValue(response([{ ...shift.staff, email: 'synthetic@example.invalid' }]));
  vi.mocked(posApi.getProducts).mockResolvedValue(response([product]));
  vi.mocked(posApi.getHotRecommendations).mockResolvedValue(response([]));
  vi.mocked(posApi.getRecommendations).mockResolvedValue(response([]));
  vi.mocked(posApi.getReorderForecast).mockResolvedValue(response([]));
  vi.mocked(posApi.getTodayOrders).mockResolvedValue(response([]));
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
});
afterEach(() => { cleanup(); client.clear(); vi.unstubAllGlobals(); });

function NextPage() {
  const [paymentOpen, setPaymentOpen] = useState(true);
  return <section><h1>下一頁</h1>{paymentOpen && <PaymentModal loading={false} onConfirm={vi.fn()} onClose={() => setPaymentOpen(false)} />}</section>;
}

async function setup() {
  const user = userEvent.setup();
  let navigate!: NavigateFunction;
  function Navigation() { navigate = useNavigate(); return null; }
  const view = render(<QueryClientProvider client={client}><MemoryRouter><Navigation /><Routes>
    <Route path="/" element={<POSCheckoutPage />} />
    <Route path="/next" element={<NextPage />} />
  </Routes></MemoryRouter></QueryClientProvider>);
  await screen.findByTestId('product-card-synthetic-product');
  const opener = screen.getByRole('button', { name: '交班' });
  await user.click(opener);
  const dialog = screen.getByRole('dialog', { name: '確認交班' });
  const cash = within(dialog).getByRole('spinbutton', { name: '結帳金額' });
  fireEvent.change(cash, { target: { value: '1234' } });
  return { user, view, opener, dialog, cash, navigate };
}
function expectNoWrite() {
  expect(posApi.closeShift).not.toHaveBeenCalled();
  expect(posApi.checkout).not.toHaveBeenCalled();
  expect(posApi.refundOrder).not.toHaveBeenCalled();
  expect(posApi.openShift).not.toHaveBeenCalled();
}

describe('real close-shift dialog lifecycle in POS', () => {
  it.each(['pointer', 'Escape', 'Enter', 'Space'])('%s cancel preserves cash and cart with zero service writes', async (method) => {
    const { user, opener, dialog } = await setup();
    if (method === 'pointer') await user.click(within(dialog).getByRole('button', { name: '取消' }));
    else if (method === 'Escape') await user.keyboard('{Escape}');
    else { await user.tab(); await user.keyboard(method === 'Enter' ? '{Enter}' : ' '); }
    expect(screen.queryByRole('dialog', { name: '確認交班' })).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
    expect(useCartStore.getState().items).toEqual(items);
    expectNoWrite();
    await user.click(opener);
    expect(screen.getByRole('spinbutton', { name: '結帳金額' })).toHaveValue(1234);
    expect(useCartStore.getState().items).toEqual(items);
    expectNoWrite();
  });

  it('contains F2/F8 and scan-like Enter across input and buttons without opening another modal', async () => {
    const { user, dialog, cash } = await setup();
    await user.keyboard('{F2}{F3}{F4}{F5}{F6}{F7}{F8}4711234{Enter}');
    expect(cash).toHaveFocus();
    await user.tab(); await user.keyboard('{F2}{F3}{F4}{F5}{F6}{F7}{F8}');
    expect(within(dialog).getByRole('button', { name: '取消' })).toHaveFocus();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.queryByRole('heading', { name: '班別報表' })).not.toBeInTheDocument();
    expect(lookupProduct).not.toHaveBeenCalled();
    expect(posApi.getShiftReport).not.toHaveBeenCalled();
    expect(useCartStore.getState().items).toEqual(items);
    expectNoWrite();
  });

  it('holds one request and its amount while pending, keeps draft after failure, then permits one retry', async () => {
    const first = deferred<AxiosResponse<ApiSuccess<ActiveShift>>>();
    const retry = deferred<AxiosResponse<ApiSuccess<ActiveShift>>>();
    vi.mocked(posApi.closeShift).mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
    const { user, dialog, cash } = await setup();
    await user.tab({ shift: true }); await user.keyboard('{Enter}');
    expect(posApi.closeShift).toHaveBeenCalledExactlyOnceWith(shift.id, 1234);
    expect(cash).toBeDisabled(); expect(dialog).toHaveFocus();
    await user.keyboard('{Escape}{F2}{F8}{Enter} ');
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    await user.click(within(dialog).getByRole('button', { name: '交班中...' }));
    fireEvent.change(cash, { target: { value: '9' } });
    expect(posApi.closeShift).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog', { name: '確認交班' })).toBeInTheDocument();
    expect(useCartStore.getState().items).toEqual(items);
    await act(async () => { first.reject(new Error('synthetic failure')); });
    expect(await screen.findByText('交班結果尚未確認，請先在班別管理核對原班別')).toBeInTheDocument();
    expect(cash).toBeEnabled(); expect(cash).toHaveValue(1234); expect(cash).toHaveFocus();
    await user.tab({ shift: true }); await user.keyboard(' ');
    expect(posApi.closeShift).toHaveBeenCalledTimes(2);
    expect(posApi.closeShift).toHaveBeenLastCalledWith(shift.id, 1234);
    await act(async () => { retry.resolve(response({ ...shift, status: 'CLOSED' })); });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '確認交班' })).not.toBeInTheDocument());
    expect(await screen.findByRole('button', { name: /開班/ })).toBeInTheDocument();
    expect(useCartStore.getState().items).toEqual(items);
    expect(posApi.checkout).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'])('late %s after real page navigation preserves the newer modal focus and cart', async (result) => {
    const pending = deferred<AxiosResponse<ApiSuccess<ActiveShift>>>();
    vi.mocked(posApi.closeShift).mockReturnValue(pending.promise);
    const { user, navigate, dialog } = await setup();
    await user.click(within(dialog).getByRole('button', { name: '確認交班' }));
    await act(async () => { navigate('/next'); });
    const nextHeading = screen.getByText('下一頁', { selector: 'h1' });
    expect(nextHeading).toHaveAttribute('inert'); expect(nextHeading).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByRole('heading', { name: '下一頁' })).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: '確認交班' })).not.toBeInTheDocument();
    const newer = screen.getByRole('spinbutton', { name: '收取金額' });
    expect(newer).toHaveFocus(); expect(newer.closest('[inert]')).toBeNull();
    expect(Array.from(document.querySelectorAll('[inert]'))).toEqual([nextHeading]);
    await act(async () => {
      if (result === 'success') pending.resolve(response({ ...shift, status: 'CLOSED' }));
      else pending.reject(new Error('synthetic late failure'));
    });
    expect(newer).toHaveFocus(); expect(useCartStore.getState().items).toEqual(items);
    expect(Array.from(document.querySelectorAll('[inert]'))).toEqual([nextHeading]);
    expect(posApi.closeShift).toHaveBeenCalledExactlyOnceWith(shift.id, 1234);
    expect(posApi.checkout).not.toHaveBeenCalled();
    // The newer modal owns these locks until it is actually dismissed.
    await user.click(within(screen.getByRole('dialog', { name: '確認結帳' })).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '下一頁' })).toBeInTheDocument();
    expect(document.querySelectorAll('[inert]')).toHaveLength(0);
    expect(nextHeading).not.toHaveAttribute('aria-hidden');
    expect(useCartStore.getState().items).toEqual(items);
    expect(posApi.closeShift).toHaveBeenCalledExactlyOnceWith(shift.id, 1234);
    expect(posApi.checkout).not.toHaveBeenCalled();
  });

  it('does not leave inert locks on the existing split-payment cancellation flow', async () => {
    const { user } = await setup();
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: '拆單' }));
    const heading = screen.getByRole('heading', { name: '拆單付款' });
    expect(heading.closest('[inert]')).toBeNull();
    const split = heading.parentElement!;
    await user.click(within(split).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('heading', { name: '拆單付款' })).not.toBeInTheDocument();
    expect(document.querySelectorAll('[inert]')).toHaveLength(0);
    expect(useCartStore.getState().items).toEqual(items); expectNoWrite();
  });

  it('does not leave inert locks on the existing manager approval cancellation flow', async () => {
    const { user } = await setup();
    await user.keyboard('{Escape}');
    const discounted = items.map(item => ({ ...item, discountRate: 20 }));
    act(() => { useCartStore.setState({ items: discounted }); });
    const checkout = screen.getByTestId('cart-checkout-button'), background = checkout.closest('fieldset')!;
    expect(background).not.toBeNull();
    await user.click(checkout);
    fireEvent.change(screen.getByRole('spinbutton', { name: '收取金額' }), { target: { value: '200' } });
    await user.click(screen.getByRole('button', { name: '確認付款' }));
    const heading = screen.getByRole('heading', { name: '管理員授權' });
    expect(heading.closest('[inert]')).toBeNull();
    await user.click(within(heading.parentElement!).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('heading', { name: '管理員授權' })).not.toBeInTheDocument();
    const payment = screen.getByRole('dialog', { name: '確認結帳' });
    expect(payment.closest('[inert]')).toBeNull();
    expect(within(payment).getByRole('spinbutton', { name: '收取金額' })).toHaveFocus();
    expect(background).toHaveAttribute('inert'); expect(background).toHaveAttribute('aria-hidden', 'true');
    expect(Array.from(document.querySelectorAll('[inert]'))).toEqual([background]);
    expect(useCartStore.getState().items).toEqual(discounted); expectNoWrite();
    await user.click(within(payment).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.querySelectorAll('[inert]')).toHaveLength(0);
    expect(background).not.toHaveAttribute('aria-hidden');
    await waitFor(() => expect(checkout).toHaveFocus());
    expect(useCartStore.getState().items).toEqual(discounted); expectNoWrite();
  });

  it('releases keyboard ownership after cancel so the existing payment cancel flow still works', async () => {
    const { user, dialog } = await setup();
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    await user.keyboard('{F2}');
    expect(screen.getByTestId('product-search-input')).toHaveFocus();
    await user.click(screen.getByTestId('cart-checkout-button'));
    const payment = screen.getByRole('dialog', { name: '確認結帳' });
    await user.click(within(payment).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(useCartStore.getState().items).toEqual(items);
    expectNoWrite();
  });
});


describe('independent backdrop keyboard-ownership regressions', () => {
  it.each(['title', 'card'])('keeps keyboard ownership after clicking the non-interactive %s surface', async (surface) => {
    const { user, dialog, cash, opener } = await setup();
    await user.click(surface === 'title' ? within(dialog).getByRole('heading', { name: '確認交班' }) : dialog);
    expect(cash).toHaveFocus();
    await user.keyboard('{F4}{Enter}');
    expect(useCartStore.getState().items).toEqual(items);
    expect(useCartStore.getState().heldCarts).toHaveLength(0);
    expect(screen.getAllByRole('dialog')).toHaveLength(1); expectNoWrite();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument(); expect(opener).toHaveFocus();
  });

  it('keeps active cart unchanged after a backdrop click then F4', async () => {
    const { user, dialog } = await setup();
    await user.click(dialog.parentElement!);
    expect(within(dialog).getByRole('spinbutton', { name: '結帳金額' })).toHaveFocus();
    await user.keyboard('{F4}');
    expect(screen.getByRole('dialog', { name: '確認交班' })).toBeInTheDocument();
    expect(useCartStore.getState().items).toEqual(items);
    expect(useCartStore.getState().heldCarts).toHaveLength(0);
    expectNoWrite();
  });

  it('prevents opening a payment modal after a backdrop click then Enter', async () => {
    const { user, dialog } = await setup();
    await user.click(dialog.parentElement!);
    expect(within(dialog).getByRole('spinbutton', { name: '結帳金額' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('dialog', { name: '確認結帳' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expectNoWrite();
  });

  it('retains Escape cancellation after a backdrop click', async () => {
    const { user, dialog, opener } = await setup();
    await user.click(dialog.parentElement!);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: '確認交班' })).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
    expectNoWrite();
  });
});


describe('independent pending backdrop regression', () => {
  it('does not mutate the cart after clicking backdrop during a pending close request', async () => {
    const pending = deferred<AxiosResponse<ApiSuccess<ActiveShift>>>();
    vi.mocked(posApi.closeShift).mockReturnValue(pending.promise);
    const { user, dialog } = await setup();
    await user.click(within(dialog).getByRole('button', { name: '確認交班' }));
    expect(dialog).toHaveFocus();
    expect(posApi.closeShift).toHaveBeenCalledExactlyOnceWith(shift.id, 1234);
    await user.click(dialog.parentElement!);
    expect(dialog).toHaveFocus();
    await user.keyboard('{F4}');
    expect(useCartStore.getState().items).toEqual(items);
    expect(useCartStore.getState().heldCarts).toHaveLength(0);
    await act(async () => { pending.reject(new Error('synthetic failure')); });
  });
});

it('keeps the till closed on an unresolved shift query and manually recovers the original drawer without opening another', async () => {
  vi.mocked(posApi.getActiveShift).mockRejectedValueOnce(new Error('Lost lookup')).mockResolvedValueOnce(response(shift));
  render(<QueryClientProvider client={client}><MemoryRouter><POSCheckoutPage /></MemoryRouter></QueryClientProvider>);
  const retry = await screen.findByRole('button', { name: '重新查回目前班別' });
  expect(screen.queryByTestId('shift-open-button')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '登出' })).toBeInTheDocument();
  expect(posApi.getActiveShift).toHaveBeenCalledTimes(1);
  expectNoWrite();
  await waitFor(() => expect(retry).toBeEnabled());
  fireEvent.click(retry);
  await screen.findByTestId('product-card-synthetic-product');
  expect(posApi.getActiveShift).toHaveBeenCalledTimes(2);
  expectNoWrite();
});

describe('F6 salesperson is not the drawer owner', () => {
  const seller = { id: 'synthetic-salesperson', fullName: '乙銷售員', email: '' };
  const roster = [{ ...shift.staff, email: '' }, seller];
  const key = ['pos-staff', 'synthetic-tenant:' + shift.staff.id];

  async function openPayment(split = false) {
    const user = userEvent.setup();
    vi.mocked(posApi.getStaff).mockResolvedValue(response(roster));
    render(<QueryClientProvider client={client}><POSCheckoutPage /></QueryClientProvider>);
    await screen.findByTestId('product-card-synthetic-product');
    await user.click(screen.getByRole('button', { name: /\(F6\)/ }));
    await user.click(await screen.findByRole('button', { name: seller.fullName }));
    await user.click(split ? screen.getByTitle('拆單付款') : screen.getByTestId('cart-checkout-button'));
    if (!split) fireEvent.change(screen.getByLabelText('收取金額'), { target: { value: '200' } });
    expect(screen.getByText('人員：' + seller.fullName)).toBeVisible();
    return user;
  }

  async function failRoster() {
    vi.mocked(posApi.getStaff).mockRejectedValueOnce({ response: { status: 503 } });
    await act(async () => { await client.refetchQueries({ queryKey: key }); });
  }

  it.each([false, true])('blocks new payment on roster failure and resumes only the selected seller (split=%s)', async split => {
    const user = await openPayment(split);
    await failRoster();
    const confirm = screen.getByRole('button', { name: '確認付款' });
    await waitFor(() => expect(confirm).toBeDisabled());
    expect(screen.queryByText('人員：' + shift.staff.fullName)).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('銷售人員');
    await user.click(confirm);
    expectNoWrite();
    expect(useCartStore.getState().currentSalesStaffId).toBe(seller.id);
    await user.click(screen.getByRole('button', { name: '取消' }));
    await user.click(screen.getByRole('button', { name: '重新查詢人員' }));
    await screen.findByRole('button', { name: /乙銷售員.*F6/ });
    await user.click(split ? screen.getByTitle('拆單付款') : screen.getByTestId('cart-checkout-button'));
    if (!split) fireEvent.change(screen.getByLabelText('收取金額'), { target: { value: '200' } });
    expect(screen.getByText('人員：' + seller.fullName)).toBeVisible();
    vi.mocked(posApi.checkout).mockRejectedValueOnce(new Error('lost response'));
    await user.click(screen.getByRole('button', { name: '確認付款' }));
    await waitFor(() => expect(useCheckoutRecoveryStore.getState().pending?.status).toBe('unknown'));
    const original = vi.mocked(posApi.checkout).mock.calls[0][0];
    expect(original).toMatchObject({ shiftId: shift.id, salesStaffId: seller.id });
    await failRoster();
    vi.mocked(posApi.getCheckoutCommand).mockRejectedValueOnce(new Error('still offline'));
    await user.click(screen.getByRole('button', { name: '查詢原訂單' }));
    await waitFor(() => expect(posApi.getCheckoutCommand).toHaveBeenCalled());
    expect(useCheckoutRecoveryStore.getState().pending?.payload).toEqual(original);
    expect(posApi.checkout).toHaveBeenCalledTimes(1);
  });

  it('does not use the shift name if a successful refresh no longer contains the chosen salesperson', async () => {
    const user = await openPayment();
    vi.mocked(posApi.getStaff).mockResolvedValue(response([roster[0]]));
    await act(async () => { await client.refetchQueries({ queryKey: key }); });
    await waitFor(() => expect(screen.getByRole('button', { name: '確認付款' })).toBeDisabled());
    expect(screen.queryByText('人員：' + shift.staff.fullName)).toBeNull();
    await user.click(screen.getByRole('button', { name: '取消' }));
    await user.click(screen.getByRole('button', { name: /\(F6\)/ }));
    await user.click(screen.getByRole('button', { name: shift.staff.fullName }));
    expect(useCartStore.getState().currentSalesStaffId).toBe(shift.staff.id);
    expectNoWrite();
  });

  it('checks the roster again when returning from manager approval', async () => {
    const user = await openPayment();
    act(() => { useCartStore.getState().updateItemDiscount(product.id, 20); });
    await user.click(screen.getByRole('button', { name: '確認付款' }));
    const pin = screen.getByRole('dialog', { name: '管理員授權' });
    await failRoster();
    for (const digit of ['1', '2', '3', '4']) await user.click(within(pin).getByRole('button', { name: digit }));
    await user.click(within(pin).getByRole('button', { name: '確認授權' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '管理員授權' })).toBeNull());
    expect(screen.getByRole('button', { name: '確認付款' })).toBeDisabled();
    expect(screen.queryByText(/管理員已授權高折扣/)).toBeNull();
    expectNoWrite();
  });
});

it('keeps F8 in control of checkout keys even if a removed control loses focus', async () => {
  const { user, dialog } = await setup();
  await user.click(within(dialog).getByRole('button', { name: '取消' }));
  vi.mocked(posApi.getShiftReport).mockImplementationOnce(() => new Promise(() => {}));
  await user.keyboard('{F8}');
  expect(await screen.findByRole('heading', { name: '班別報表' })).toBeInTheDocument();
  fireEvent.keyDown(window, { key: 'Enter' });
  expect(screen.queryByRole('dialog', { name: '確認結帳' })).toBeNull();
  fireEvent.keyDown(window, { key: 'F6' });
  expect(screen.queryByRole('heading', { name: '切換銷售人員' })).toBeNull();
  fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
  expect(screen.getByRole('heading', { name: '班別報表' })).toBeInTheDocument();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByRole('heading', { name: '班別報表' })).toBeNull();
  expect(useCartStore.getState().items).toEqual(items);
  expectNoWrite();
});
