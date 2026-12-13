import { checkoutRecoveryPathV2 } from '../../../packages/contracts/src/v2/checkout-recovery';
import { webcrypto } from 'node:crypto';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCheckout } from '../hooks/useCheckout';
import { useCartStore } from '../store/cartStore';
import { useCheckoutRecoveryStore } from '../store/checkoutRecoveryStore';
import { checkoutPayloadHash } from '../services/checkoutPayloadHash';
import { posApi } from '../api/pos';

vi.mock('../api/pos', () => ({ posApi: { checkout: vi.fn(), getCheckoutCommand: vi.fn(), getPackageCheckoutCommand: vi.fn(), getCheckoutContext: vi.fn() } }));
const product = { id: 'product-1', name: 'Synthetic product', sku: 'SYNTHETIC', retailPrice: 100, stockQuantity: 3 };
const result = { id: 'original-order', orderNumber: 'SYNTHETIC-1', totalAmount: '100', paymentMethod: 'CASH', items: [{ productId: product.id, quantity: 1, unitPrice: '100', finalUnitPrice: '100' }] };
const success = vi.fn(); const toast = vi.fn();
function hook() { return renderHook(() => useCheckout({ shiftId: 'shift-1', onSuccess: success, showToast: toast })); }
beforeEach(() => {
  vi.restoreAllMocks(); vi.clearAllMocks(); localStorage.clear();
  vi.stubGlobal("crypto", webcrypto);
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_name: string, _options: unknown, callback: (lock: unknown) => unknown) => callback({}) } });
  useCheckoutRecoveryStore.setState({ scope: null, pending: null });
  useCartStore.setState({ items: [{ product, quantity: 1, discountRate: 0 }], orderDiscountAmount: 0, orderDiscountNote: '', paymentMethod: 'CASH', currentSalesStaffId: 'cashier-1', heldCarts: [], draftScope: null, customerId: null, selectedCustomer: null });
  vi.mocked(posApi.getCheckoutContext).mockResolvedValue({ data: { success: true, data: { tenantId: 'tenant-1', userId: 'cashier-1' } } } as Awaited<ReturnType<typeof posApi.getCheckoutContext>>);
});

afterAll(() => vi.unstubAllGlobals());

describe('Frozen POS checkout recovery (synthetic API)', () => {
  it.each(['SHIFT_CROSSED_MIDNIGHT','SHIFT_NOT_OPEN','DAY_ALREADY_CLOSED'])('keeps the cart after a confirmed first %s denial, but never releases a lost send',async code=>{
    const response={status:409,data:{success:false,error:{code,command:{code:'CONFLICT',retryability:'NONE',outcomeStatus:'REJECTED',requestId:'synthetic'}}}};
    const h=hook();await waitFor(()=>expect(h.result.current.contextReady).toBe(true));
    vi.mocked(posApi.checkout).mockRejectedValueOnce({response});
    await act(()=>h.result.current.handleCheckout());expect(h.result.current.pending).toBeNull();
    expect(useCartStore.getState().items).toHaveLength(1);
    vi.mocked(posApi.checkout).mockRejectedValueOnce(new Error('lost')).mockRejectedValueOnce({response});
    await act(()=>h.result.current.handleCheckout());const saved=h.result.current.pending?.payload;
    await act(()=>h.result.current.handleCheckout());expect(h.result.current.pending?.payload).toEqual(saved);
  });

  const invalidExactAmount=(config?:{method:string;url:string},status=422,command:unknown={
    code:'VALIDATION',retryability:'NONE',outcomeStatus:'REJECTED',requestId:'synthetic-exact',
  })=>({response:{status,config,data:{success:false,error:{code:'INVALID_EXACT_AMOUNT',command}}}});
  it.each([false,true])('releases an exact-pricing rejection on its own initial POST only (package=%s)',async usesPackage=>{
    const h=hook();await waitFor(()=>expect(h.result.current.contextReady).toBe(true));
    const item={...product,retailPrice:0.99};
    if(usesPackage) act(()=>{useCartStore.getState().addPackage(item,2,{revisionId:'rev-a',revision:1,label:'盒'});});
    act(()=>{
      const original=useCartStore.getState().items[0];
      useCartStore.setState({items:[{...original,product:item,discountRate:5.5}]});
    });
    const exactRejection=invalidExactAmount({method:'post',url:usesPackage?'/pos/package-checkouts':'/pos/checkout'});
    vi.mocked(posApi.checkout).mockRejectedValueOnce(exactRejection);
    await act(()=>h.result.current.handleCheckout());
    expect(h.result.current.pending).toBeNull();
    expect(useCartStore.getState().items[0].discountRate).toBe(5.5);
    expect(toast).toHaveBeenCalledWith({type:'error',message:expect.stringContaining('請調整折扣或付款金額')});
    expect(success).not.toHaveBeenCalled();
    act(()=>{useCartStore.setState({items:useCartStore.getState().items.map(line=>({...line,discountRate:5}))});});
    vi.mocked(posApi.checkout).mockRejectedValueOnce(new Error('lost')).mockRejectedValueOnce(exactRejection);
    await act(()=>h.result.current.handleCheckout());
    const saved=h.result.current.pending;
    expect(saved?.status).toBe('unknown');
    expect(saved?.payload.commandId).not.toEqual(vi.mocked(posApi.checkout).mock.calls[0][0].commandId);
    expect(saved?.payload.cartItems[0].discountRate).toBe(5);
    await act(()=>h.result.current.handleCheckout());
    expect(h.result.current.pending).toEqual(saved);
  });
  it.each([
    ['another route',invalidExactAmount({method:'post',url:'/pos/refund-commands'})],
    ['GET claim',invalidExactAmount({method:'get',url:'/pos/checkout'})],
    ['non-422',invalidExactAmount({method:'post',url:'/pos/checkout'},500)],
    ['missing route',invalidExactAmount()],
    ['malformed envelope',invalidExactAmount({method:'post',url:'/pos/checkout'},422,{code:'VALIDATION'})],
  ])('preserves recovery when exact-pricing denial is unverified: %s',async(_name,rejection)=>{
    const h=hook();await waitFor(()=>expect(h.result.current.contextReady).toBe(true));
    vi.mocked(posApi.checkout).mockRejectedValueOnce(rejection);
    await act(()=>h.result.current.handleCheckout());
    expect(h.result.current.pending?.status).toBe('unknown');
    expect(useCartStore.getState().items).toHaveLength(1);
    expect(toast).not.toHaveBeenCalled();
  });

  it.each(['PACKAGE_REVISION_UNAVAILABLE','PACKAGE_QUANTITY_MISMATCH'])('releases only a confirmed first package rejection: %s', async code => {
    const reply = {response:{status:409,data:{success:false,error:{code,
      command:{code:'CONFLICT',retryability:'NONE',outcomeStatus:'REJECTED',requestId:'test-package'}}}}};
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    act(() => { useCartStore.getState().addPackage(product,2,{revisionId:'rev-a',revision:1,label:'盒'}); });
    vi.mocked(posApi.checkout).mockRejectedValueOnce(reply);
    await act(() => h.result.current.handleCheckout());
    expect(h.result.current.pending).toBeNull();
    expect(useCartStore.getState().items[0].quantity).toBe(3);
    expect(useCartStore.getState().items[0].packages?.[0].count).toBe(1);
    vi.mocked(posApi.checkout).mockRejectedValueOnce(new Error('lost')).mockRejectedValueOnce(reply);
    await act(() => h.result.current.handleCheckout());
    const unknown = h.result.current.pending;
    await act(() => h.result.current.handleCheckout());
    expect(h.result.current.pending?.payload).toEqual(unknown?.payload);
    expect(h.result.current.pending?.status).toBe('conflict');
  });

  it('restores a lost mixed package sale and verifies the v2 lookup hash', async () => {
    const cashier = hook(); await waitFor(() => expect(cashier.result.current.contextReady).toBe(true));
    const pack = {revisionId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',revision:1,label:'盒'};
    act(() => { expect(useCartStore.getState().addPackage(product,2,pack)).toBe(true); });
    vi.mocked(posApi.checkout).mockRejectedValueOnce(new Error('response lost'));
    await act(() => cashier.result.current.handleCheckout());
    const payload = vi.mocked(posApi.checkout).mock.calls[0][0];
    expect(payload.payloadVersion).toBe(2);
    expect(payload.cartItems).toEqual([
      {productId:product.id,quantity:2,discountRate:0,packageRevisionId:pack.revisionId,packageCount:1},
      {productId:product.id,quantity:1,discountRate:0},
    ]);
    cashier.unmount();
    const restored = hook(); await waitFor(() => expect(restored.result.current.pending?.status).toBe('unknown'));
    expect(restored.result.current.pending?.payload).toEqual(payload);
    expect(useCartStore.getState().items[0].packages?.[0]).toMatchObject({...pack,unitsPerPackage:2,count:1});
    vi.mocked(posApi.checkout).mockRejectedValueOnce(new Error('retry response lost'));
    await act(() => restored.result.current.handleCheckout());
    expect(vi.mocked(posApi.checkout).mock.calls[1][0]).toEqual(payload);
    vi.mocked(posApi.getPackageCheckoutCommand).mockResolvedValue({ data: { success:true,data:{
      commandId:payload.commandId, status:'SUCCEEDED',payloadHash:await checkoutPayloadHash(payload),
      result:{...result,totalAmount:'300',items:[result.items[0],{...result.items[0],quantity:2}]},
    } } } as Awaited<ReturnType<typeof posApi.getPackageCheckoutCommand>>);
    await act(() => restored.result.current.queryCheckout());
    expect(posApi.getPackageCheckoutCommand).toHaveBeenCalledWith(payload.commandId);
    expect(posApi.getCheckoutCommand).not.toHaveBeenCalled();
    expect(restored.result.current.checkoutResult?.id).toBe(result.id);
    expect(useCheckoutRecoveryStore.getState().pending).toBeNull();
  });

  it('keeps an ambiguous split after replay, even if the new server rejects split tender', async () => {
    const response = {status:422,data:{success:false,error:{code:'REFUND_SPLIT_TENDER_UNSUPPORTED',
      command:{code:'VALIDATION',requestId:'trace',retryability:'NONE',outcomeStatus:'REJECTED'}}}};
    vi.mocked(posApi.checkout).mockRejectedValueOnce(new Error('response lost')).mockRejectedValueOnce({response});
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(() => h.result.current.handleCheckout([{method:'CASH',amount:20},{method:'CARD',amount:80}]));
    const pending = h.result.current.pending;
    expect(pending?.status).toBe('unknown');
    await act(() => h.result.current.handleCheckout());
    expect(h.result.current.pending).toEqual(pending);
    expect(vi.mocked(posApi.checkout).mock.calls[1]).toEqual(vi.mocked(posApi.checkout).mock.calls[0]);
    expect(useCartStore.getState().items).toHaveLength(1);
  });

  it('retains a frozen split when a 422 lacks the authoritative rejection envelope', async () => {
    vi.mocked(posApi.checkout).mockRejectedValueOnce({response:{status:422,data:{success:false,
      error:{code:'REFUND_SPLIT_TENDER_UNSUPPORTED'}}}});
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(() => h.result.current.handleCheckout([{method:'CASH',amount:20},{method:'CARD',amount:80}]));
    expect(h.result.current.pending?.status).toBe('unknown');
  });

  it('queries a frozen v1 command through the new read adapter without serializing the payload', () => {
    const commandId = '00000000-0000-4000-8000-0000000000AB';
    expect(checkoutRecoveryPathV2({ commandId, resultVersion: 1 })).toBe('/pos/checkout-commands/' + commandId.toLowerCase());
    expect(() => checkoutRecoveryPathV2({ commandId, resultVersion: 2 })).toThrow();
    expect(() => checkoutRecoveryPathV2({ commandId: '../other', resultVersion: 1 })).toThrow();
  });
  it('rejects a failed identity envelope even if it includes a previous cashier scope', async () => {
    vi.mocked(posApi.getCheckoutContext).mockResolvedValue({ data: { success: false, data: { tenantId: 'tenant-1', userId: 'cashier-1' } } } as unknown as Awaited<ReturnType<typeof posApi.getCheckoutContext>>);
    const h = hook(); await waitFor(() => expect(h.result.current.recoveryError).toBeTruthy());
    expect(h.result.current.contextReady).toBe(false);
    expect(useCheckoutRecoveryStore.getState().scope).toBeNull();
  });
  it.each(['', 'null', '{', '{}', JSON.stringify({ status: 'unknown', payload: { commandId: 'bad' }, draft: { items: [] } })])(
    'keeps damaged storage and prevents creating a replacement checkout: %j', async raw => {
      const key = 'pos-checkout-intent-v1:tenant-1:cashier-1';
      localStorage.setItem(key, raw);
      const h = hook(); await waitFor(() => expect(h.result.current.recoveryError).toBeTruthy());
      await act(async () => { await h.result.current.handleCheckout(); });
      expect(h.result.current.contextReady).toBe(false);
      expect(localStorage.getItem(key)).toBe(raw);
      expect(posApi.checkout).not.toHaveBeenCalled();
    });
  it.each([
    ['missing receipt', { success: true }],
    ['failed envelope', { success: false, data: result }],
    ['bad total', { success: true, data: { ...result, totalAmount: 'NaN' } }],
    ['future version', { success: true, data: { ...result, resultVersion: 2 } }],
    ['invalid line', { success: true, data: { ...result, items: [{}] } }],
  ])('retains the frozen checkout after a malformed 2xx POST: %s', async (_name, body) => {
    vi.mocked(posApi.checkout).mockResolvedValue({ data: body } as Awaited<ReturnType<typeof posApi.checkout>>);
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(async () => { await h.result.current.handleCheckout(); });
    expect(h.result.current.pending?.status).toBe('unknown');
    expect(h.result.current.checkoutResult).toBeNull();
    expect(success).not.toHaveBeenCalled();
  });
  it('preserves a matching-hash command when GET omits the original receipt', async () => {
    vi.mocked(posApi.checkout).mockRejectedValue(new Error('lost response'));
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(async () => { await h.result.current.handleCheckout(); });
    const payload = vi.mocked(posApi.checkout).mock.calls[0][0];
    const body = { success: true, data: { status: 'SUCCEEDED', commandId: payload.commandId, payloadHash: await checkoutPayloadHash(payload) } };
    vi.mocked(posApi.getCheckoutCommand).mockResolvedValue({ data: body } as Awaited<ReturnType<typeof posApi.getCheckoutCommand>>);
    await act(async () => { await h.result.current.queryCheckout(); });
    expect(h.result.current.pending?.payload).toEqual(payload);
    expect(h.result.current.checkoutResult).toBeNull();
  });
  it('retains unsupported stored versions byte-for-byte and blocks a new checkout', async () => {
    const key = 'pos-checkout-intent-v1:tenant-1:cashier-1';
    const saved = JSON.stringify({ status: 'unknown', payload: { commandId: 'original', payloadVersion: 9 }, draft: { items: [] } });
    localStorage.setItem(key, saved);
    const h = hook();
    await waitFor(() => expect(h.result.current.recoveryError).toBeTruthy());
    expect(h.result.current.contextReady).toBe(false);
    await act(async () => { await h.result.current.handleCheckout(); });
    expect(posApi.checkout).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBe(saved);
  });
  it('persists before sending, guards double submit, retains unknown draft and queries the original order', async () => {
    let fail: (reason: Error) => void = () => {};
    vi.mocked(posApi.checkout).mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    let first: Promise<void> = Promise.resolve();
    act(() => { first = h.result.current.handleCheckout(); void h.result.current.handleCheckout(); });
    expect(posApi.checkout).toHaveBeenCalledTimes(1);
    const payload = vi.mocked(posApi.checkout).mock.calls[0][0];
    expect(payload.commandId).toBeTruthy();
    expect(localStorage.getItem('pos-checkout-intent-v1:tenant-1:cashier-1')).toContain(payload.commandId);
    act(() => { useCartStore.getState().clearCart(); useCartStore.getState().holdCurrentCart(); useCartStore.getState().setSalesStaff('other'); useCartStore.getState().updateQuantity(product.id, 3); });
    expect(useCartStore.getState().items[0].quantity).toBe(1);
    await act(async () => { fail(new Error('Lost response')); await first; });
    expect(h.result.current.pending?.status).toBe('unknown'); expect(success).not.toHaveBeenCalled();
    expect(useCartStore.getState().items).toHaveLength(1);
    vi.mocked(posApi.getCheckoutCommand).mockResolvedValue({ data: { success: true, data: { commandId: payload.commandId, status: 'SUCCEEDED', payloadHash: await checkoutPayloadHash(payload), result } } } as Awaited<ReturnType<typeof posApi.getCheckoutCommand>>);
    await act(async () => { await h.result.current.queryCheckout(); });
    expect(h.result.current.checkoutResult?.id).toBe('original-order');
    expect(useCartStore.getState().items).toHaveLength(0);
    expect(localStorage.getItem('pos-checkout-intent-v1:tenant-1:cashier-1')).toBeNull();
  });

  it.each([{}, { tenantId: 'store', userId: '' }, { tenantId: 'a:b', userId: 'c' },
    { tenantId: 'a', userId: 'b:c' }, { tenantId: 'store', userId: false },
    { tenantId: 'store', userId: 'a' + String.fromCharCode(0) + 'b' }, { tenantId: 'store', userId: 'a' + String.fromCharCode(129) + 'b' }])(
    'rejects malformed cashier context instead of manufacturing a recovery key: %j', async context => {
      vi.mocked(posApi.getCheckoutContext).mockResolvedValue({ data: { success: true, data: context } } as Awaited<ReturnType<typeof posApi.getCheckoutContext>>);
      const h = hook(); await waitFor(() => expect(h.result.current.recoveryError).toContain('身分'));
      expect(h.result.current.contextReady).toBe(false);
      await act(async () => { await h.result.current.handleCheckout(); await h.result.current.queryCheckout(); });
      expect(posApi.checkout).not.toHaveBeenCalled(); expect(posApi.getCheckoutCommand).not.toHaveBeenCalled();
      expect(useCheckoutRecoveryStore.getState().scope).toBeNull(); expect(localStorage.length).toBe(0);
      h.unmount();
    },
  );

  it('freezes an unsupported transaction status and never retries automatically', async () => {
    vi.mocked(posApi.checkout).mockRejectedValue(new Error('Lost response'));
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(async () => { await h.result.current.handleCheckout(); });
    const payload = vi.mocked(posApi.checkout).mock.calls[0][0];
    vi.mocked(posApi.getCheckoutCommand).mockResolvedValue({ data: { success: true, data: {
      commandId: payload.commandId, status: 'NEW_SERVER_STATE',
    } } } as unknown as Awaited<ReturnType<typeof posApi.getCheckoutCommand>>);
    await act(async () => { await h.result.current.queryCheckout(); await h.result.current.handleCheckout(); });
    expect(h.result.current.pending).toMatchObject({ payload, status: 'conflict' });
    expect(success).not.toHaveBeenCalled(); expect(posApi.checkout).toHaveBeenCalledTimes(1);
    h.unmount();
  });

  it('does not accept another command with an identical cart hash', async () => {
    vi.mocked(posApi.checkout).mockRejectedValue(new Error('Lost response'));
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(async () => { await h.result.current.handleCheckout(); });
    const payload = vi.mocked(posApi.checkout).mock.calls[0][0];
    vi.mocked(posApi.getCheckoutCommand).mockResolvedValue({ data: { success: true, data: {
      commandId: crypto.randomUUID(), status: 'SUCCEEDED', payloadHash: await checkoutPayloadHash(payload), result,
    } } } as Awaited<ReturnType<typeof posApi.getCheckoutCommand>>);
    await act(async () => { await h.result.current.queryCheckout(); await h.result.current.handleCheckout(); });
    expect(h.result.current.pending).toMatchObject({ payload, status: 'conflict' });
    expect(h.result.current.checkoutResult).toBeNull(); expect(posApi.checkout).toHaveBeenCalledTimes(1);
    h.unmount();
  });

  it.each([{ tenantId: 'tenant-1', userId: 'cashier-2' }, { tenantId: 'tenant-2', userId: 'cashier-1' }])(
    'ignores a late lookup from the previous identity after switching to %j', async nextContext => {
      vi.mocked(posApi.checkout).mockRejectedValue(new Error('Lost response'));
      const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
      await act(async () => { await h.result.current.handleCheckout(); });
      let reply!: (value: Awaited<ReturnType<typeof posApi.getCheckoutCommand>>) => void;
      vi.mocked(posApi.getCheckoutCommand).mockImplementation(() => new Promise(resolve => { reply = resolve; }));
      let inFlight!: Promise<void>; act(() => { inFlight = h.result.current.queryCheckout(); });
      h.unmount();
      vi.mocked(posApi.getCheckoutContext).mockResolvedValue({ data: { success: true, data: nextContext } } as Awaited<ReturnType<typeof posApi.getCheckoutContext>>);
      const next = hook(); await waitFor(() => expect(next.result.current.contextReady).toBe(true));
      act(() => { useCartStore.getState().addItem(product); });
      await act(async () => { await next.result.current.handleCheckout(); });
      const frozen = JSON.stringify(useCheckoutRecoveryStore.getState().pending);
      expect(useCheckoutRecoveryStore.getState().pending?.status).toBe('unknown');
      await act(async () => { reply({ data: { success: true, data: { commandId: crypto.randomUUID(), status: 'SUCCEEDED', payloadHash: 'wrong', result } } } as Awaited<ReturnType<typeof posApi.getCheckoutCommand>>); await inFlight; });
      expect(JSON.stringify(useCheckoutRecoveryStore.getState().pending)).toBe(frozen);
      expect(next.result.current.checkoutResult).toBeNull(); expect(posApi.checkout).toHaveBeenCalledTimes(2);
      next.unmount();
    },
  );

  it('refresh restores unknown and a query miss resends exactly the frozen command', async () => {
    vi.mocked(posApi.checkout).mockRejectedValue(new Error('Disconnected'));
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(async () => { await h.result.current.handleCheckout([{ method: 'CARD', amount: 100 }]); });
    const payload = vi.mocked(posApi.checkout).mock.calls[0][0];
    expect(payload).toMatchObject({ paymentMethod: 'CARD', payments: [{ method: 'CARD', amount: 100 }] });
    const original = JSON.stringify(payload);
    h.unmount();
    useCheckoutRecoveryStore.setState({ scope: null, pending: null }); useCartStore.setState({ items: [] });
    const refreshed = hook(); await waitFor(() => expect(refreshed.result.current.pending?.status).toBe('unknown'));
    expect(useCartStore.getState().items).toHaveLength(1);
    vi.mocked(posApi.getCheckoutCommand).mockResolvedValue({ data: { success: true, data: { commandId: payload.commandId, status: 'UNKNOWN' } } } as Awaited<ReturnType<typeof posApi.getCheckoutCommand>>);
    await act(async () => { await refreshed.result.current.queryCheckout(); });
    expect(posApi.getCheckoutCommand).toHaveBeenCalledTimes(1);
    expect(posApi.getCheckoutCommand).toHaveBeenCalledWith(payload.commandId);
    expect(posApi.checkout).toHaveBeenCalledTimes(1);
    expect(refreshed.result.current.pending).toMatchObject({ status: 'unknown', payload });
    expect(refreshed.result.current.checkoutResult).toBeNull();
    expect(success).not.toHaveBeenCalled();
    const cardReceipt = { ...result, paymentMethod: 'CARD', payments: [{ method: 'CARD', amount: '100' }] };
    vi.mocked(posApi.checkout).mockResolvedValue({ data: { success: true, data: cardReceipt } } as Awaited<ReturnType<typeof posApi.checkout>>);
    await act(async () => { await refreshed.result.current.handleCheckout([{ method: 'CASH', amount: 100 }]); });
    expect(vi.mocked(posApi.checkout).mock.calls[1][0]).toEqual(payload);
    expect(posApi.checkout).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(vi.mocked(posApi.checkout).mock.calls[1][0])).toBe(original);
    expect(refreshed.result.current.checkoutResult?.id).toBe('original-order');
    expect(refreshed.result.current.checkoutResult).toEqual(cardReceipt);
    expect(refreshed.result.current.pending).toBeNull();
    expect(refreshed.result.current.recoveryError).toBeNull();
    expect(localStorage.getItem('pos-checkout-intent-v1:tenant-1:cashier-1')).toBeNull();
    expect(useCartStore.getState().items).toHaveLength(0);
    expect(success).toHaveBeenCalledTimes(1);
  });

  it.each([
    result,
    { ...result, paymentMethod: 'CARD' },
    { ...result, paymentMethod: 'CARD', payments: [{ method: 'CASH', amount: '100' }] },
    { ...result, paymentMethod: 'CARD', payments: [{ method: 'CARD', amount: '99' }] },
    { ...result, payments: [{ method: 'CARD', amount: '100' }] },
  ])('retains the original CARD intent on unverified retry payment, case %#', async receipt => {
    vi.mocked(posApi.checkout).mockRejectedValueOnce(new Error('Disconnected'));
    const h = hook();
    await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(async () => { await h.result.current.handleCheckout([{ method: 'CARD', amount: 100 }]); });
    const payload = vi.mocked(posApi.checkout).mock.calls[0][0];
    expect(h.result.current.pending).toMatchObject({ status: 'unknown', payload });
    vi.mocked(posApi.checkout).mockResolvedValueOnce({ data: { success: true, data: receipt } } as Awaited<ReturnType<typeof posApi.checkout>>);
    await act(async () => { await h.result.current.handleCheckout([{ method: 'CASH', amount: 100 }]); });
    expect(vi.mocked(posApi.checkout).mock.calls[1][0]).toEqual(payload);
    expect(h.result.current.checkoutResult).toBeNull();
    expect(h.result.current.pending).toMatchObject({ status: 'conflict', payload });
    expect(h.result.current.recoveryError).toContain('衝突');
    const saved = localStorage.getItem('pos-checkout-intent-v1:tenant-1:cashier-1');
    expect(JSON.parse(saved ?? 'null')).toMatchObject({ status: 'conflict', payload });
    await act(async () => { await h.result.current.handleCheckout(); });
    expect(posApi.checkout).toHaveBeenCalledTimes(2);
    expect(useCartStore.getState().items).toHaveLength(1);
    expect(success).not.toHaveBeenCalled();
  });

  it('blocks POST when intent persistence fails', async () => {
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Quota exceeded'); });
    await act(async () => { await h.result.current.handleCheckout(); });
    expect(posApi.checkout).not.toHaveBeenCalled(); expect(useCartStore.getState().items).toHaveLength(1);
    expect(h.result.current.recoveryError).toContain('本次操作未完成');
  });

  it('keeps conflict evidence and blocks automatic replacement or resend', async () => {
    vi.mocked(posApi.checkout).mockRejectedValue({ response: { status: 409 } });
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(async () => { await h.result.current.handleCheckout(); });
    expect(h.result.current.pending?.status).toBe('conflict');
    await act(async () => { await h.result.current.handleCheckout(); });
    expect(posApi.checkout).toHaveBeenCalledTimes(1); expect(localStorage.length).toBe(1);
  });

  it.each([
    ['disconnect', new Error('Disconnected')],
    ['500', { response: { status: 500 } }],
    ['401', { response: { status: 401 } }],
    ['403', { response: { status: 403 } }],
  ])('keeps conflict through a failed %s lookup and refresh, blocking every submit entry', async (_name, failure) => {
    vi.mocked(posApi.checkout).mockRejectedValue({ response: { status: 409 } });
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(async () => { await h.result.current.handleCheckout(); });
    const payload = vi.mocked(posApi.checkout).mock.calls[0][0];
    const storageKey = 'pos-checkout-intent-v1:tenant-1:cashier-1';
    const conflictRecord = localStorage.getItem(storageKey);
    vi.mocked(posApi.getCheckoutCommand).mockRejectedValue(failure);
    await act(async () => { await h.result.current.queryCheckout(); });
    expect(h.result.current.pending?.status).toBe('conflict');
    expect(h.result.current.recoveryError).toContain('管理員');
    expect(localStorage.getItem(storageKey)).toBe(conflictRecord);
    act(() => {
      useCheckoutRecoveryStore.getState().mark('pending');
      useCheckoutRecoveryStore.getState().mark('unknown');
    });
    expect(h.result.current.pending?.status).toBe('conflict');
    expect(localStorage.getItem(storageKey)).toBe(conflictRecord);
    await act(async () => {
      await h.result.current.handleCheckout();
      await h.result.current.handleCheckout([{ method: 'CARD', amount: 100 }]);
    });
    expect(posApi.checkout).toHaveBeenCalledTimes(1);
    h.unmount();
    useCheckoutRecoveryStore.setState({ scope: null, pending: null });
    useCartStore.setState({ items: [] });
    const refreshed = hook(); await waitFor(() => expect(refreshed.result.current.contextReady).toBe(true));
    expect(refreshed.result.current.pending).toMatchObject({ status: 'conflict', payload });
    await act(async () => {
      await refreshed.result.current.handleCheckout();
      await refreshed.result.current.handleCheckout([{ method: 'CASH', amount: 100 }]);
    });
    expect(posApi.checkout).toHaveBeenCalledTimes(1);
    expect(success).not.toHaveBeenCalled();
    expect(useCartStore.getState().items).toHaveLength(1);
    expect(localStorage.getItem(storageKey)).toBe(conflictRecord);
  });

  it.each(['UNKNOWN', 'SUCCEEDED'] as const)('keeps known conflict after a successful %s lookup and refresh', async (status) => {
    vi.mocked(posApi.checkout).mockRejectedValue({ response: { status: 409 } });
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(async () => { await h.result.current.handleCheckout(); });
    const payload = vi.mocked(posApi.checkout).mock.calls[0][0];
    const saved = localStorage.getItem('pos-checkout-intent-v1:tenant-1:cashier-1');
    const response = status === 'SUCCEEDED'
      ? { commandId: payload.commandId, status, payloadHash: await checkoutPayloadHash(payload), result }
      : { commandId: payload.commandId, status };
    vi.mocked(posApi.getCheckoutCommand).mockResolvedValue({ data: { success: true, data: response } } as Awaited<ReturnType<typeof posApi.getCheckoutCommand>>);
    await act(async () => { await h.result.current.queryCheckout(); });
    expect(h.result.current.pending?.status).toBe('conflict');
    expect(h.result.current.checkoutResult).toBeNull();
    expect(h.result.current.recoveryError).toContain('管理員');
    expect(localStorage.getItem('pos-checkout-intent-v1:tenant-1:cashier-1')).toBe(saved);
    h.unmount(); useCheckoutRecoveryStore.setState({ scope: null, pending: null });
    const refreshed = hook(); await waitFor(() => expect(refreshed.result.current.contextReady).toBe(true));
    expect(refreshed.result.current.pending).toMatchObject({ status: 'conflict', payload });
    await act(async () => {
      await refreshed.result.current.handleCheckout();
      await refreshed.result.current.handleCheckout([{ method: 'CARD', amount: 100 }]);
    });
    expect(posApi.checkout).toHaveBeenCalledTimes(1); expect(success).not.toHaveBeenCalled();
  });

  it('does not confirm a lookup result belonging to a different payload', async () => {
    vi.mocked(posApi.checkout).mockRejectedValue(new Error('Lost response'));
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(async () => { await h.result.current.handleCheckout(); });
    const payload = vi.mocked(posApi.checkout).mock.calls[0][0];
    vi.mocked(posApi.getCheckoutCommand).mockResolvedValue({ data: { success: true, data: { commandId: payload.commandId, status: 'SUCCEEDED', payloadHash: 'different-intent-hash', result } } } as Awaited<ReturnType<typeof posApi.getCheckoutCommand>>);
    await act(async () => { await h.result.current.queryCheckout(); });
    expect(h.result.current.pending?.status).toBe('conflict'); expect(h.result.current.checkoutResult).toBeNull();
    expect(useCartStore.getState().items).toHaveLength(1); expect(localStorage.length).toBe(1);
  });

  it('persists only business fields, excluding a supplied PIN', async () => {
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    const draft = { items: useCartStore.getState().items, paymentMethod: 'CASH' as const, orderDiscountAmount: 0, orderDiscountNote: '', currentSalesStaffId: 'cashier-1' };
    act(() => { useCheckoutRecoveryStore.getState().prepare({ commandId: crypto.randomUUID(), cartItems: [{ productId: product.id, quantity: 1, discountRate: 0 }], shiftId: 'shift-1', paymentMethod: 'CASH', orderDiscountAmount: 0, adminPin: 'synthetic-secret' }, draft); });
    expect(localStorage.getItem('pos-checkout-intent-v1:tenant-1:cashier-1')).not.toContain('synthetic-secret');
    expect(localStorage.getItem('pos-checkout-intent-v1:tenant-1:cashier-1')).not.toContain('adminPin');
  });

  it('whitelists recovery draft fields even if given the full editable store', async () => {
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    act(() => { useCartStore.getState().setCustomer({ id: 'A', name: 'SYNTHETIC-PRIVATE-NAME', phone: 'SYNTHETIC-PRIVATE-PHONE',
      rfmSegment: 'vip', totalSpent: 123456, purchaseCount: 7, lastPurchaseDate: null, daysSinceLastPurchase: null,
      recentPurchases: [], supplementDueItems: [] }); });
    act(() => { useCheckoutRecoveryStore.getState().prepare({ commandId: crypto.randomUUID(), cartItems: [{ productId: product.id, quantity: 1, discountRate: 0 }],
      shiftId: 'shift-1', paymentMethod: 'CASH', orderDiscountAmount: 0, customerId: 'A' }, useCartStore.getState()); });
    const saved = JSON.parse(localStorage.getItem('pos-checkout-intent-v1:tenant-1:cashier-1')!);
    expect(saved.payload.customerId).toBe('A');
    expect(Object.keys(saved.draft).sort()).toEqual(['items', 'paymentMethod', 'orderDiscountAmount', 'orderDiscountNote', 'currentSalesStaffId'].sort());
  });

  it.each(['customer only', 'same content new revision'])('does not clear a later draft changed by %s on an old confirmed response', async (change) => {
    let reply!: (value: Awaited<ReturnType<typeof posApi.checkout>>) => void;
    vi.mocked(posApi.checkout).mockImplementation(() => new Promise(resolve => { reply = resolve; }));
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    let submission!: Promise<void>; act(() => { submission = h.result.current.handleCheckout(); });
    act(() => {
      // Deliberately bypass the ordinary frozen-cart UI, as the existing late-cart probe does.
      if (change === 'customer only') useCartStore.setState({ customerId: 'new-draft-customer' });
      else useCartStore.setState({ draftRevision: useCartStore.getState().draftRevision + 1 });
    });
    await act(async () => { reply({ data: { success: true, data: result } } as Awaited<ReturnType<typeof posApi.checkout>>); await submission; });
    expect(useCartStore.getState().items).toHaveLength(1);
    if (change === 'customer only') expect(useCartStore.getState().customerId).toBe('new-draft-customer');
    expect(h.result.current.checkoutResult?.id).toBe(result.id);
  });
  it('uses draft customerId in the frozen payload, restores only the ID and confirms without private profile persistence', async () => {
    const member = { id: 'A', name: 'Synthetic private A', phone: 'SYNTHETIC-PRIVATE-PHONE', rfmSegment: 'vip' as const,
      totalSpent: 654321, purchaseCount: 7, lastPurchaseDate: null, daysSinceLastPurchase: null, recentPurchases: [], supplementDueItems: [] };
    useCartStore.getState().setCustomer(member);
    useCartStore.getState().setPaymentMethod('CARD');
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    vi.mocked(posApi.checkout).mockRejectedValue(new Error('Synthetic lost response'));
    await act(async () => { await h.result.current.handleCheckout(); });
    const original = vi.mocked(posApi.checkout).mock.calls[0][0];
    expect(original).toMatchObject({ customerId: 'A', paymentMethod: 'CARD' });
    const saved = localStorage.getItem('pos-checkout-intent-v1:tenant-1:cashier-1')!;
    for (const privateField of ['selectedCustomer', 'SYNTHETIC-PRIVATE-PHONE', 'Synthetic private A', '654321', 'rfmSegment', 'heldCarts']) expect(saved).not.toContain(privateField);
    h.unmount(); useCheckoutRecoveryStore.setState({ scope: null, pending: null });
    useCartStore.setState({ items: [], selectedCustomer: null, customerId: null });
    const restored = hook(); await waitFor(() => expect(restored.result.current.pending?.status).toBe('unknown'));
    expect(useCartStore.getState()).toMatchObject({ customerId: 'A', selectedCustomer: null, paymentMethod: 'CARD' });
    vi.mocked(posApi.checkout).mockResolvedValue({ data: { success: true, data: { ...result, paymentMethod: 'CARD' } } } as Awaited<ReturnType<typeof posApi.checkout>>);
    await act(async () => { await restored.result.current.handleCheckout([{ method: 'CASH', amount: 100 }]); });
    expect(vi.mocked(posApi.checkout).mock.calls[1][0]).toEqual(original);
    expect(useCartStore.getState()).toMatchObject({ items: [], customerId: null, selectedCustomer: null });
  });

  it('preserves a later cart when the original response arrives', async () => {
    let reply: (value: Awaited<ReturnType<typeof posApi.checkout>>) => void = () => {};
    vi.mocked(posApi.checkout).mockImplementation(() => new Promise((resolve) => { reply = resolve; }));
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    let submission: Promise<void> = Promise.resolve(); act(() => { submission = h.result.current.handleCheckout(); });
    useCartStore.setState({ items: [{ product, quantity: 3, discountRate: 0 }] });
    await act(async () => { reply({ data: { success: true, data: result } } as Awaited<ReturnType<typeof posApi.checkout>>); await submission; });
    expect(useCartStore.getState().items[0].quantity).toBe(3); expect(h.result.current.checkoutResult?.id).toBe(result.id);
  });

  it('restores only the authenticated tenant and cashier, keeping the other record private', async () => {
    vi.mocked(posApi.checkout).mockRejectedValue({ response: { status: 401 } });
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(async () => { await h.result.current.handleCheckout(); }); h.unmount();
    vi.mocked(posApi.getCheckoutContext).mockResolvedValue({ data: { success: true, data: { tenantId: 'tenant-2', userId: 'cashier-2' } } } as Awaited<ReturnType<typeof posApi.getCheckoutContext>>);
    const other = hook(); await waitFor(() => expect(other.result.current.contextReady).toBe(true));
    expect(other.result.current.pending).toBeNull(); expect(localStorage.length).toBe(1);
    expect(useCartStore.getState().items).toHaveLength(0);
    other.unmount();
    vi.mocked(posApi.getCheckoutContext).mockResolvedValue({ data: { success: true, data: { tenantId: 'tenant-1', userId: 'cashier-1' } } } as Awaited<ReturnType<typeof posApi.getCheckoutContext>>);
    const restored = hook(); await waitFor(() => expect(restored.result.current.pending?.status).toBe('unknown'));
    expect(restored.result.current.pending?.payload.commandId).toBe(vi.mocked(posApi.checkout).mock.calls[0][0].commandId);
  });
});

it.each([
  { ...result, paymentMethod: 'CARD' },
  { ...result, items: [{ ...result.items[0], quantity: 2 }] },
  { ...result, items: [{ ...result.items[0], productId: 'another-product' }] },
])('never clears a checkout when the posted receipt disagrees with the frozen lines, case %#', async receipt => {
  const h = hook();
  await waitFor(() => expect(h.result.current.contextReady).toBe(true));
  vi.mocked(posApi.checkout).mockResolvedValue({ data: { success: true, data: receipt } } as Awaited<ReturnType<typeof posApi.checkout>>);
  await act(async () => { await h.result.current.handleCheckout(); });
  const frozen = h.result.current.pending;
  expect(frozen?.status).toBe('conflict');
  expect(h.result.current.checkoutResult).toBeNull();
  await act(async () => { await h.result.current.handleCheckout(); });
  expect(posApi.checkout).toHaveBeenCalledTimes(1);
  expect(h.result.current.pending?.payload).toEqual(frozen?.payload);
  expect(useCartStore.getState().items).toHaveLength(1);
  expect(success).not.toHaveBeenCalled();
});

describe('Cross-tab checkout protection', () => {
  it('does not send or replace another tab’s unknown intent; reload restores it', async () => {
    const a = hook(); await waitFor(() => expect(a.result.current.contextReady).toBe(true));
    vi.mocked(posApi.checkout).mockRejectedValueOnce(new Error('response lost'));
    await act(() => a.result.current.handleCheckout());
    const original = a.result.current.pending;
    const key = 'pos-checkout-intent-v1:tenant-1:cashier-1';
    const bytes = localStorage.getItem(key);
    // A second tab hydrated before the first one submitted.
    act(() => useCheckoutRecoveryStore.setState({ pending: null }));
    await act(() => a.result.current.handleCheckout());
    expect(posApi.checkout).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(key)).toBe(bytes);
    expect(a.result.current.recoveryError).toContain('另一個分頁');
    a.unmount();
    const restored = hook(); await waitFor(() => expect(restored.result.current.pending?.payload).toEqual(original?.payload));
  });
  it('refuses to send if Web Locks is unavailable', async () => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(() => h.result.current.handleCheckout());
    expect(posApi.checkout).not.toHaveBeenCalled();
    expect(h.result.current.recoveryError).toContain('無法安全協調');
  });
  it('does not send if saved state cannot be read at the locked boundary', async () => {
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('storage unavailable'); });
    await act(() => h.result.current.handleCheckout());
    expect(posApi.checkout).not.toHaveBeenCalled();
    expect(h.result.current.recoveryError).toContain('無法讀取紀錄');
  });
  it('refuses concurrent operations while a different tab owns the lock', async () => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_: string, __: unknown, callback: (lock: unknown) => unknown) => callback(null) } });
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    await act(() => h.result.current.handleCheckout());
    expect(posApi.checkout).not.toHaveBeenCalled();
    expect(h.result.current.recoveryError).toContain('另一個分頁正在處理');
  });
  it('does not delete a different saved command on a stale confirmation', async () => {
    const h = hook(); await waitFor(() => expect(h.result.current.contextReady).toBe(true));
    vi.mocked(posApi.checkout).mockRejectedValueOnce(new Error('lost'));
    await act(() => h.result.current.handleCheckout());
    const first = h.result.current.pending!;
    const key = 'pos-checkout-intent-v1:tenant-1:cashier-1';
    const different = JSON.parse(localStorage.getItem(key)!);
    different.payload.commandId = '00000000-0000-4000-8000-000000000002';
    const bytes = JSON.stringify(different); localStorage.setItem(key, bytes);
    expect(useCheckoutRecoveryStore.getState().confirm(first.payload.commandId)).toBe(false);
    expect(localStorage.getItem(key)).toBe(bytes);
  });
});
