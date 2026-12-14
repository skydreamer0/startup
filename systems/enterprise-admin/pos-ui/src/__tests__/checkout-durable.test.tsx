import { webcrypto } from 'node:crypto';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import CheckoutCases from '../components/CheckoutCases';
import { useCheckout } from '../hooks/useCheckout';
import { checkoutIntents, type CheckoutIntent } from '../api/checkoutIntents';
import { posApi } from '../api/pos';
import { useCheckoutRecoveryStore } from '../store/checkoutRecoveryStore';
import { useCartStore } from '../store/cartStore';

vi.mock('../api/pos', () => ({posApi:{getCheckoutContext:vi.fn(),checkout:vi.fn()}}));
vi.mock('../api/checkoutIntents', () => ({checkoutIntents:{
  list:vi.fn(),get:vi.fn(),reserve:vi.fn(),review:vi.fn(),identify:vi.fn(),ack:vi.fn(),
}}));
const shiftId = '20000000-0000-4000-8000-000000000000';
const priorId = '20000000-0000-4000-8000-000000000001';
const product = {id:'p',name:'合成商品',sku:'SYN',stockQuantity:10,retailPrice:25};
const receipt = {id:'original-order',orderNumber:'SYN-25',totalAmount:'25',paymentMethod:'CASH', items:[{productId:'p',quantity:1,unitPrice:'25',finalUnitPrice:'25'}]};
let saved: CheckoutIntent;
function hook() {return renderHook(() => useCheckout({shiftId,onSuccess:vi.fn(),showToast:vi.fn()}));}
beforeEach(() => {
  vi.resetAllMocks(); localStorage.clear(); vi.stubGlobal('crypto',webcrypto);
  useCheckoutRecoveryStore.setState({scope:null,pending:null});
  useCartStore.setState({draftScope:null,draftRevision:0,items:[{product,quantity:1,discountRate:0}],orderDiscountNote:'',
    orderDiscountAmount:0,paymentMethod:'CASH',customerId:null,currentSalesStaffId:null});
  vi.mocked(posApi.getCheckoutContext).mockResolvedValue({data:{success:true,data:{
    tenantId:'tenant', userId:'cashier', checkoutRecoveryVersion:2,checkoutDraftWatermark:'server-v1',canReconcileCheckout:false,
  }}} as Awaited<ReturnType<typeof posApi.getCheckoutContext>>);
  vi.mocked(checkoutIntents.list).mockResolvedValue([]);
  vi.mocked(checkoutIntents.reserve).mockImplementation(async key => (saved = {...key,status:'PREPARED',canSubmit:true,reservationToken:'b'.repeat(64)}));
  vi.mocked(checkoutIntents.get).mockImplementation(async () => ({...saved,status:'SUCCEEDED',result:receipt}));
});
afterEach(() => {vi.restoreAllMocks();vi.unstubAllGlobals();});
it('reads the matching original after a lost payment response and never posts a second payment', async () => {
  vi.mocked(posApi.checkout).mockRejectedValue(new Error('lost after commit'));
  const h = hook();await waitFor(() => expect(h.result.current.contextReady).toBe(true));
  await act(() => h.result.current.handleCheckout());
  expect(h.result.current.checkoutResult?.id).toBe(receipt.id);
  expect(posApi.checkout).toHaveBeenCalledTimes(1);expect(checkoutIntents.get).toHaveBeenCalledTimes(1);
  expect(checkoutIntents.reserve).toHaveBeenCalledWith(expect.objectContaining({draftWatermark:'server-v1',observedTotal:'25'}));
});
it('retains the editable second buyer and requires new explicit payment confirmation with the same candidate and watermark',async () => {
  vi.mocked(checkoutIntents.reserve).mockImplementationOnce(async key => ({...key,submittedCommandId:key.commandId,commandId:priorId,
    needsIdentification:true,status:'SUCCEEDED',canSubmit:false,result:receipt}));
  const h=hook();await waitFor(() => expect(h.result.current.contextReady).toBe(true));
  await act(() => h.result.current.handleCheckout());
  const loser=h.result.current.pending!.payload.commandId;
  const cartIntent = h.result.current.pending;
  expect(cartIntent?.reserved).toBeUndefined();
  expect(cartIntent && !cartIntent.reserved && cartIntent.matchingCommandId).toBe(priorId);
  expect(h.result.current.checkoutResult).toBeNull();expect(posApi.checkout).not.toHaveBeenCalled();
  await act(() => h.result.current.chooseMatch(false));
  expect(useCartStore.getState().items).toHaveLength(1);expect(posApi.checkout).not.toHaveBeenCalled();
  await act(() => h.result.current.handleCheckout());
  expect(checkoutIntents.reserve).toHaveBeenLastCalledWith(expect.objectContaining({commandId:loser,distinctFrom:priorId,draftWatermark:'server-v1'}));
  expect(posApi.checkout).toHaveBeenCalledTimes(1);
});
it('keeps an unknown payment discoverable while allowing unrelated shopping after explicit handoff',async () => {
  vi.mocked(posApi.checkout).mockRejectedValue(new Error('lost'));
  vi.mocked(checkoutIntents.get).mockImplementation(async () => ({...saved,status:'UNKNOWN'}));
  const h=hook();await waitFor(() => expect(h.result.current.contextReady).toBe(true));
  await act(() => h.result.current.handleCheckout());await act(() => h.result.current.handleCheckout());
  expect(posApi.checkout).toHaveBeenCalledTimes(1);
  expect(h.result.current.serverRows[0].status).toBe('UNKNOWN');
  await act(() => h.result.current.leaveForReview!());
  expect(h.result.current.pending).toBeNull();expect(h.result.current.serverRows).toHaveLength(1);
});
it('reads server records and disables new sales when browser storage cannot be read',async () => {
  vi.spyOn(Storage.prototype,'getItem').mockImplementation(() => { throw Error('storage unavailable'); });
  const h=hook();await waitFor(() => expect(checkoutIntents.list).toHaveBeenCalled());
  expect(h.result.current.contextReady).toBe(false);
  await act(() => h.result.current.handleCheckout());
  expect(checkoutIntents.reserve).not.toHaveBeenCalled(); expect(posApi.checkout).not.toHaveBeenCalled();
});

it('keeps a pending candidate visible after its suggested original has been reconciled on another terminal',async () => {
  const original = {commandId:priorId,status:'RECONCILED',createdAt:'2026-12-11T00:00:00Z'};
  const alias:CheckoutIntent = {...original,status:'RECONCILED',shiftId,payloadHash:'a'.repeat(64),payloadVersion:1,
    submittedCommandId:'20000000-0000-4000-8000-000000000002',needsIdentification:true,possibleOriginals:[original]};
  const view = vi.fn().mockResolvedValue(undefined);
  render(<CheckoutCases rows={[alias]} canReview={false} refresh={vi.fn()} viewOriginal={view}/>);
  await act(async () => {fireEvent.click(screen.getByRole('button',{name:'確認為 '+priorId+'，查回原單'}));});
  expect(view).toHaveBeenCalledWith(alias,priorId);
});

const forbidden = { response: { status: 403, data: { success: false, error: { code: 'FORBIDDEN' } } } };
it('keeps a denied drawer frozen across lookup and reload without suggesting a connection failure', async () => {
  vi.mocked(checkoutIntents.reserve).mockRejectedValue(forbidden);
  vi.mocked(checkoutIntents.get).mockRejectedValue({ response: { status: 404 } });
  vi.mocked(checkoutIntents.review).mockRejectedValue(forbidden);
  const first = hook();
  await waitFor(() => expect(first.result.current.contextReady).toBe(true));
  await act(() => first.result.current.handleCheckout());
  const original = first.result.current.pending!.payload.commandId;
  expect(first.result.current.recoveryError).toMatch(/權限.*本人班別.*勿再次收款/);
  expect(first.result.current.recoveryError).not.toContain('恢復連線');
  first.unmount();
  const second = hook();
  await waitFor(() => expect(second.result.current.recoveryError).toContain('本人班別'));
  await act(() => second.result.current.queryCheckout());
  expect(second.result.current.pending?.payload.commandId).toBe(original);
  expect(second.result.current.pending?.status).toBe('unknown');
  expect(second.result.current.leaveForReview).toBeUndefined();
  expect(checkoutIntents.review).toHaveBeenCalledWith(expect.objectContaining({ commandId: original }), 'UNKNOWN');
  expect(checkoutIntents.reserve).toHaveBeenCalledTimes(1);
  expect(posApi.checkout).not.toHaveBeenCalled();
});

it('shows a forbidden follow-up without discarding the original payment or reposting it', async () => {
  vi.mocked(posApi.checkout).mockRejectedValue(new Error('lost after commit'));
  vi.mocked(checkoutIntents.get).mockRejectedValueOnce(forbidden);
  const h = hook();
  await waitFor(() => expect(h.result.current.contextReady).toBe(true));
  await act(() => h.result.current.handleCheckout());
  expect(h.result.current.recoveryError).toContain('權限');
  expect(h.result.current.pending?.payload.commandId).toBe(saved.commandId);
  await act(() => h.result.current.queryCheckout());
  expect(h.result.current.checkoutResult?.id).toBe(receipt.id);
  expect(h.result.current.pending).toBeNull();
  expect(h.result.current.recoveryError).toBeNull();
  expect(checkoutIntents.reserve).toHaveBeenCalledTimes(1);
  expect(posApi.checkout).toHaveBeenCalledTimes(1);
});

it.each([new Error('offline'), { response: { status: 403 } }, { response: { ...forbidden.response, status: 503 } }])(
  'does not infer a permission decision from a missing or inconsistent response',
  async err => {
    vi.mocked(checkoutIntents.reserve).mockRejectedValue(err);
    vi.mocked(checkoutIntents.get).mockRejectedValue(err);
    const h = hook();
    await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(() => h.result.current.handleCheckout());
    expect(h.result.current.recoveryError).not.toContain('本人班別');
    expect(h.result.current.pending?.status).toBe('unknown');
    expect(posApi.checkout).not.toHaveBeenCalled();
  },
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const listRaces = [403, 503].flatMap(status => ['first', 'last'].map(order => ({
  status, order, error: status === 403 ? forbidden : { response: { status } },
})));

it.each(listRaces)('keeps a drawer refusal when list $status finishes $order', async ({ order, error }) => {
  vi.mocked(checkoutIntents.reserve).mockRejectedValue(forbidden);
  vi.mocked(checkoutIntents.get).mockRejectedValue({ response: { status: 404 } });
  vi.mocked(checkoutIntents.review).mockRejectedValue(forbidden);
  const h = hook();
  await waitFor(() => expect(h.result.current.contextReady).toBe(true));
  await act(() => h.result.current.handleCheckout());
  const original = h.result.current.pending!.payload.commandId;
  const scope = h.result.current.checkoutScope;
  const list = deferred<CheckoutIntent[]>();
  const review = deferred<CheckoutIntent>();
  vi.mocked(checkoutIntents.list).mockReturnValueOnce(list.promise);
  vi.mocked(checkoutIntents.review).mockReturnValueOnce(review.promise);
  act(() => { window.dispatchEvent(new Event('online')); });
  await waitFor(() => expect(checkoutIntents.review).toHaveBeenCalledTimes(2));
  expect(checkoutIntents.list).toHaveBeenCalledTimes(2);
  expect(checkoutIntents.review).toHaveBeenLastCalledWith(expect.objectContaining({ commandId: original }), 'UNKNOWN');
  const failList = () => act(async () => { list.reject(error); });
  if (order === 'first') await failList();
  const beforeReview = h.result.current.recoveryError;
  await act(async () => { review.reject(forbidden); });
  if (order === 'last') await failList();
  expect(beforeReview).toContain('勿再次收款');
  expect(h.result.current.recoveryError).toMatch(/權限.*本人班別.*勿再次收款/);
  expect(h.result.current.checkoutScope).toBe(scope);
  expect(h.result.current.pending?.payload.commandId).toBe(original);
  expect(h.result.current.pending?.status).toBe('unknown');
  expect(h.result.current.leaveForReview).toBeUndefined();
  expect(checkoutIntents.reserve).toHaveBeenCalledTimes(1);
  expect(posApi.checkout).not.toHaveBeenCalled();
});

it.each(listRaces)('preserves confirmed recovery when list $status finishes $order', async ({ order, error }) => {
  vi.mocked(posApi.checkout).mockRejectedValue(new Error('reply lost after commit'));
  vi.mocked(checkoutIntents.get).mockRejectedValueOnce(new Error('offline'));
  const first = hook();
  await waitFor(() => expect(first.result.current.contextReady).toBe(true));
  await act(() => first.result.current.handleCheckout());
  expect(first.result.current.pending?.payload.commandId).toBe(saved.commandId);
  first.unmount();
  const list = deferred<CheckoutIntent[]>();
  const lookup = deferred<CheckoutIntent>();
  vi.mocked(checkoutIntents.list).mockReturnValueOnce(list.promise);
  vi.mocked(checkoutIntents.get).mockReturnValueOnce(lookup.promise);
  const h = hook();
  await waitFor(() => expect(checkoutIntents.get).toHaveBeenCalledTimes(2));
  expect(checkoutIntents.list).toHaveBeenCalledTimes(2);
  expect(checkoutIntents.get).toHaveBeenLastCalledWith(saved.commandId);
  const failList = () => act(async () => { list.reject(error); });
  if (order === 'first') await failList();
  await act(async () => { lookup.resolve({ ...saved, status: 'SUCCEEDED', result: receipt }); });
  if (order === 'last') await failList();
  expect(h.result.current.checkoutResult?.id).toBe(receipt.id);
  expect(h.result.current.pending).toBeNull();
  expect(h.result.current.recoveryError).toBeNull();
  expect(checkoutIntents.reserve).toHaveBeenCalledTimes(1);
  expect(posApi.checkout).toHaveBeenCalledTimes(1);
});

it('still reports an unavailable list without an active checkout', async () => {
  vi.mocked(checkoutIntents.list).mockRejectedValue({ response: { status: 503 } });
  const h = hook();
  await waitFor(() => expect(h.result.current.recoveryError).toContain('暫時無法查回伺服器交易'));
  expect(h.result.current.pending).toBeNull();
  expect(checkoutIntents.get).not.toHaveBeenCalled();
});

it('ignores the pre-sale list even after the original receipt has been acknowledged', async () => {
  const list = deferred<CheckoutIntent[]>();
  vi.mocked(checkoutIntents.list).mockReturnValueOnce(list.promise);
  const h = hook();
  await waitFor(() => expect(checkoutIntents.list).toHaveBeenCalledTimes(1));
  await act(() => h.result.current.handleCheckout());
  expect(h.result.current.checkoutResult?.id).toBe(receipt.id);
  vi.mocked(checkoutIntents.ack).mockResolvedValue({
    data: { success: true, data: { commandId: saved.commandId } },
  } as Awaited<ReturnType<typeof checkoutIntents.ack>>);
  await act(() => h.result.current.closeReceipt());
  await act(async () => { list.reject(forbidden); });
  expect(h.result.current.checkoutResult).toBeNull();
  expect(h.result.current.pending).toBeNull();
  expect(h.result.current.recoveryError).toBeNull();
  expect(posApi.checkout).toHaveBeenCalledTimes(1);
});

it('ignores a stale list failure after a newer refresh has succeeded', async () => {
  const first = deferred<CheckoutIntent[]>();
  vi.mocked(checkoutIntents.list).mockReturnValueOnce(first.promise);
  const h = hook();
  await waitFor(() => expect(checkoutIntents.list).toHaveBeenCalledTimes(1));
  await act(async () => { window.dispatchEvent(new Event('online')); });
  expect(checkoutIntents.list).toHaveBeenCalledTimes(2);
  await act(async () => { first.reject(forbidden); });
  expect(h.result.current.recoveryError).toBeNull();
  expect(checkoutIntents.reserve).not.toHaveBeenCalled();
  expect(posApi.checkout).not.toHaveBeenCalled();
});

it('keeps a scope invalidation visible when the previous list fails', async () => {
  const list = deferred<CheckoutIntent[]>();
  vi.mocked(checkoutIntents.list).mockReturnValueOnce(list.promise);
  const h = hook();
  await waitFor(() => expect(checkoutIntents.list).toHaveBeenCalledTimes(1));
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'pos_accessToken' })); });
  await act(async () => { list.reject(forbidden); });
  expect(h.result.current.checkoutScope).toBeNull();
  expect(h.result.current.recoveryError).toContain('其他分頁已變更登入或交易');
});

it.each(listRaces)('keeps the other-tab warning when list $status finishes $order before any intent', async ({ order, error }) => {
  const list = deferred<CheckoutIntent[]>();
  vi.mocked(checkoutIntents.list).mockReturnValueOnce(list.promise);
  const h = hook();
  await waitFor(() => expect(checkoutIntents.list).toHaveBeenCalledTimes(1));
  const scope = h.result.current.checkoutScope;
  const lockName = 'pos-checkout-intent-v1:' + scope;
  const fail = () => act(async () => { list.reject(error); });
  await navigator.locks.request(lockName, { ifAvailable: true }, async owner => {
    expect(owner).toBeTruthy();
    if (order === 'first') await fail();
    await act(() => h.result.current.handleCheckout());
    if (order === 'last') await fail();
    await navigator.locks.request(lockName, { ifAvailable: true }, lock => expect(lock).toBeNull());
    expect(h.result.current.checkoutScope).toBe(scope);
    expect(h.result.current.pending).toBeNull();
    expect(useCartStore.getState().items).toHaveLength(1);
    expect(checkoutIntents.reserve).not.toHaveBeenCalled();
    expect(checkoutIntents.get).not.toHaveBeenCalled();
    expect(posApi.checkout).not.toHaveBeenCalled();
    expect(h.result.current.recoveryError).toContain('另一個分頁正在處理結帳');
  });
});

it('retires the busy warning when this tab can proceed, before the new sale returns', async () => {
  const h = hook();
  await waitFor(() => expect(h.result.current.contextReady).toBe(true));
  await navigator.locks.request('pos-checkout-intent-v1:' + h.result.current.checkoutScope, { ifAvailable: true },
    () => act(() => h.result.current.handleCheckout()));
  expect(h.result.current.recoveryError).toContain('另一個分頁正在處理結帳');
  const entered = deferred<void>();
  const release = deferred<void>();
  const reserve = vi.mocked(checkoutIntents.reserve).getMockImplementation()!;
  vi.mocked(checkoutIntents.reserve).mockImplementationOnce(async key => {
    entered.resolve();
    await release.promise;
    return reserve(key);
  });
  let retry!: Promise<void>;
  await act(async () => {
    retry = h.result.current.handleCheckout();
    await entered.promise;
  });
  const duringRetry = h.result.current.recoveryError;
  await act(async () => { release.resolve(); await retry; });
  expect(duringRetry).toBeNull();
  expect(h.result.current.checkoutResult?.id).toBe(receipt.id);
  expect(h.result.current.recoveryError).toBeNull();
  expect(checkoutIntents.reserve).toHaveBeenCalledTimes(1);
  expect(posApi.checkout).toHaveBeenCalledTimes(1);
});

it('discards only the old draft warning and still reports a new standalone list failure', async () => {
  const list = deferred<CheckoutIntent[]>();
  vi.mocked(checkoutIntents.list).mockReturnValueOnce(list.promise);
  const h = hook();
  await waitFor(() => expect(checkoutIntents.list).toHaveBeenCalledTimes(1));
  await navigator.locks.request('pos-checkout-intent-v1:' + h.result.current.checkoutScope, { ifAvailable: true },
    () => act(() => h.result.current.handleCheckout()));
  expect(h.result.current.recoveryError).toContain('另一個分頁正在處理結帳');
  act(() => useCartStore.getState().clearCart());
  expect(h.result.current.recoveryError).toBeNull();
  await act(async () => { list.reject(forbidden); });
  expect(h.result.current.recoveryError).toBeNull();
  vi.mocked(checkoutIntents.list).mockRejectedValueOnce({ response: { status: 503 } });
  await act(async () => { window.dispatchEvent(new Event('online')); });
  expect(h.result.current.recoveryError).toContain('暫時無法查回伺服器交易');
  expect(checkoutIntents.reserve).not.toHaveBeenCalled();
  expect(posApi.checkout).not.toHaveBeenCalled();
});

it('still reports a list outage when an idle cart was cleared without any checkout attempt', async () => {
  const list = deferred<CheckoutIntent[]>();
  vi.mocked(checkoutIntents.list).mockReturnValueOnce(list.promise);
  const h = hook();
  await waitFor(() => expect(checkoutIntents.list).toHaveBeenCalledTimes(1));
  act(() => useCartStore.getState().clearCart());
  await act(async () => { list.reject({ response: { status: 503 } }); });
  expect(h.result.current.pending).toBeNull();
  expect(h.result.current.recoveryError).toContain('暫時無法查回伺服器交易');
});
