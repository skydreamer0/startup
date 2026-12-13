import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import RefundModal from '../components/RefundModal';
import { useCheckoutRecoveryStore as checkoutSession } from '../store/checkoutRecoveryStore';
import { readPendingPost } from '../../../packages/contracts/src/v2/browser-command';
import type { PosOrderSummary } from '../api/pos';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../api/client', () => ({ default: { get, post } }));
const orderId = '11111111-1111-4111-8111-111111111111';
const itemId = '22222222-2222-4222-8222-222222222222';
const productId = '33333333-3333-4333-8333-333333333333';
const paymentId = '44444444-4444-4444-8444-444444444444';
const refundId = '55555555-5555-4555-8555-555555555555';
const scope = 'wave2-test-reader';
const key = JSON.stringify(['partial-refund-v2', scope, orderId]);
const order: PosOrderSummary = {
  id: orderId, orderNumber: 'SYN-WAVE2', status: 'completed', paymentMethod: 'CASH',
  createdAt: '2026-12-03T02:00:00.000Z', totalAmount: '60', discountAmount: '0',
  items: [{ id: itemId, productId, product: { id: productId, sku: 'SYN', name: 'Synthetic' }, quantity: 3, unitPrice: '20', finalUnitPrice: '20' }],
};
const options = { status: 200, data: { success: true, data: {
    orderId, revision: 0, policyVersion: 'TEST_ONLY_V1', currency: 'TWD', remainingAmount: '60',
    lines: [{ orderItemId: itemId, productId, remainingQuantity: '3', remainingAmount: '60' }],
    payments: [{ paymentId, method: 'CASH', remainingAmount: '60' }],
  } } };
let client: QueryClient;
function mount(selected=order) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const close = vi.fn(), confirm = vi.fn().mockResolvedValue(undefined);
  render(<QueryClientProvider client={client}><RefundModal order={selected} scope={scope} onClose={close} onConfirm={confirm} loading={false}/></QueryClientProvider>);
  return { close, confirm };
}
beforeEach(() => {
  checkoutSession.setState({ scope });
  localStorage.setItem('pos_accessToken', 'synthetic-refund-session');
});
afterEach(() => {
  cleanup(); client?.clear(); sessionStorage.removeItem(key); vi.resetAllMocks();
  localStorage.removeItem('pos_accessToken'); checkoutSession.setState({ scope: null });
});

it('keeps the whole-order reason first and confirm last even with partial refund enabled', () => {
  mount();
  const reason = screen.getByLabelText('退款原因（選填）');
  const confirm = screen.getByRole('button', { name: '確認退款' });
  expect(reason).toHaveFocus();
  fireEvent.keyDown(reason, { key: 'Tab', shiftKey: true });
  expect(confirm).toHaveFocus();
  fireEvent.keyDown(confirm, { key: 'Tab' });
  expect(reason).toHaveFocus();
});

it('allows native select interaction and locks all refund dismissal paths until the original receipt arrives', async () => {
  get.mockResolvedValue(options);
  let complete!: (value: unknown) => void;
  post.mockReturnValue(new Promise(resolve => { complete = resolve; }));
  const { close, confirm } = mount();
  fireEvent.click(screen.getByRole('button', { name: '部分退款' }));
  const line = await screen.findByRole('combobox', { name: '商品明細' });
  const payment = screen.getByRole('combobox', { name: '原付款' });
  expect(fireEvent.pointerDown(line)).toBe(true);
  expect(fireEvent.pointerDown(payment)).toBe(true);
  fireEvent.change(line, { target: { value: itemId } });
  fireEvent.change(payment, { target: { value: paymentId } });
  fireEvent.change(screen.getByLabelText('退款數量'), { target: { value: '1' } });
  fireEvent.change(screen.getByLabelText('退款金額'), { target: { value: '20' } });
  fireEvent.change(screen.getByLabelText('部分退款原因'), { target: { value: 'Synthetic refund' } });
  fireEvent.click(screen.getByRole('button', { name: '登記部分退款' }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(sessionStorage.getItem(key)).not.toBeNull();
  const dialog = screen.getByRole('dialog', { name: '登記退款' });
  expect(dialog).toHaveAttribute('aria-busy', 'true');
  const back = screen.getByRole('button', { name: '返回整單退款' });
  const dismiss = screen.getByRole('button', { name: '關閉退款視窗' });
  expect(back).toBeDisabled();
  expect(dismiss).toBeDisabled();
  fireEvent.click(back); fireEvent.click(dismiss);
  fireEvent.keyDown(dialog, { key: 'Escape' });
  fireEvent.click(document.querySelector('[data-pos-modal="refund"]')!);
  expect(close).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  const command = post.mock.calls[0][1] as { commandId: string };
  await act(async () => complete({ status: 201, data: { success: true, data: {
    status: 'SUCCEEDED', commandId: command.commandId, resultVersion: 2, payloadHash: 'a'.repeat(64),
    result: { refundId, orderId, orderItemId: itemId, paymentId, amount: '20', quantity: '1', method: 'CASH',
      currency: 'TWD', remainingAmount: '40', revision: 1, policyVersion: 'TEST_ONLY_V1',
      occurredAt: '2026-12-03T02:01:00.000Z', businessDate: '2026-12-03' },
  } } }));
  expect(await screen.findByText(/已登記退款 20 元/)).toBeVisible();
  expect(sessionStorage.getItem(key)).toBeNull();
  expect(dismiss).toBeEnabled();
  fireEvent.click(dismiss);
  expect(close).toHaveBeenCalledTimes(1);
});

it('reopens the unknown original refund, never switches to a new refund and posts only on explicit exact replay', async () => {
  get.mockResolvedValue(options);
  post.mockRejectedValue(new Error('synthetic lost response'));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const confirm = vi.fn();
  function Harness() {
    const [open, setOpen] = useState(true);
    return open ? <RefundModal order={order} scope={scope} onClose={() => setOpen(false)} onConfirm={confirm} loading={false}/>
      : <button onClick={() => setOpen(true)}>重新開啟退款</button>;
  }
  render(<QueryClientProvider client={client}><Harness/></QueryClientProvider>);
  fireEvent.click(screen.getByRole('button', {name: '部分退款'}));
  const line = await screen.findByRole('combobox', {name: '商品明細'});
  const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), {target: {value}});
  change('商品明細', itemId); change('原付款', paymentId);
  change('退款數量', '1'); change('退款金額', '20'); change('部分退款原因', '原命令');
  fireEvent.click(screen.getByRole('button', {name: '登記部分退款'}));
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('UNKNOWN'));
  const sent = post.mock.calls[0], frozen = sessionStorage.getItem(key);
  expect(frozen).not.toBeNull();
  expect(line).toBeDisabled();
  expect(screen.getByRole('button', {name: '返回整單退款'})).toBeDisabled();
  fireEvent.click(screen.getByRole('button', {name: '關閉退款視窗'}));
  fireEvent.click(screen.getByRole('button', {name: '重新開啟退款'}));
  expect(await screen.findByRole('button', {name: '重送原退款命令'})).toBeEnabled();
  expect(screen.queryByRole('button', {name: '確認退款'})).not.toBeInTheDocument();
  expect(screen.getByRole('button', {name: '返回整單退款'})).toBeDisabled();
  expect(sessionStorage.getItem(key)).toBe(frozen);
  expect(post).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', {name: '重送原退款命令'}));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  expect(post.mock.calls[1]).toEqual(sent);
  expect(sessionStorage.getItem(key)).toBe(frozen);
  expect(confirm).not.toHaveBeenCalled();
});

const optionsKey = ['refund-options', scope, orderId] as const;
const getStatus = (status: number) => ({ response: { status } });
const openPartial = () => fireEvent.click(screen.getByRole('button', { name: '部分退款' }));
const freshSubmit = () => screen.getByRole('button', { name: '登記部分退款' });
async function preparePartial() {
  await screen.findByRole('combobox', { name: '商品明細' });
  for (const [label, value] of [
    ['商品明細', itemId], ['原付款', paymentId], ['退款數量', '1'], ['退款金額', '20'], ['部分退款原因', '合成原因'],
  ]) fireEvent.change(screen.getByLabelText(label, { exact: true }), { target: { value } });
}
it('evicts only the current cashier’s inactive order snapshots on an uncertain card refund', async () => {
  get.mockResolvedValue({ status: 200, data: { success: true, data: {
    ...options.data.data, revision: 1, remainingAmount: '40',
    lines: [{ orderItemId: itemId, productId, remainingQuantity: '2', remainingAmount: '40' }],
    payments: [{ paymentId, method: 'CARD', remainingAmount: '40' }],
  } } });
  post.mockRejectedValue(new Error('lost reply'));
  const { confirm } = mount({ ...order, paymentMethod: 'CARD', paymentStatus: 'partially_refunded' });
  const current = ['pos-today-orders', scope, 'shift', '2026-12-03'];
  const other = ['pos-today-orders', 'other', 'shift', '2026-12-03'];
  client.setQueryData(current, [order]);
  client.setQueryData(other, ['untouched']);
  expect(screen.getByText(/外部退款狀態未確認/)).toBeVisible();
  expect(screen.queryByRole('button', { name: '確認退款' })).toBeNull();
  expect(screen.queryByRole('button', { name: '返回整單退款' })).toBeNull();
  await preparePartial();
  fireEvent.click(freshSubmit());
  await screen.findByRole('button', { name: '查回原退款' });
  expect(client.getQueryData(current)).toBeUndefined();
  expect(client.getQueryData(other)).toEqual(['untouched']);
  expect(post.mock.calls[0][1]).toMatchObject({ expectedRevision: 1, amount: '20', paymentId });
  expect(confirm).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledOnce();
  expect(sessionStorage.getItem(key)).not.toBeNull();
});

it('offers no new refund against a verified zero balance', async () => {
  get.mockResolvedValue({ ...options, data: { success: true, data: {
    ...options.data.data, revision: 2, remainingAmount: '0',
    lines: [{ orderItemId: itemId, productId, remainingQuantity: '0', remainingAmount: '0' }],
    payments: [{ paymentId, method: 'CASH', remainingAmount: '0' }],
  } } });
  const { confirm } = mount({ ...order, paymentStatus: 'refunded' });
  expect(await screen.findByText('可退款餘額 0 TWD')).toBeVisible();
  expect(screen.getByText(/另行核對實際退現/)).toBeVisible();
  expect(freshSubmit()).toBeDisabled();
  expect(screen.queryByRole('button', { name: '確認退款' })).toBeNull();
  expect(confirm).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

function expectOptionsHidden() {
  expect(screen.queryByText('可退款餘額 60 TWD')).not.toBeInTheDocument();
  expect(screen.queryByText('CASH · 60')).not.toBeInTheDocument();
  expect(screen.queryByRole('combobox', { name: '原付款' })).not.toBeInTheDocument();
  expect(screen.queryByLabelText('退款金額')).not.toBeInTheDocument();
}

it.each([403, 401])('evicts refund options after %s and restores only a fresh authorized response', async status => {
  get.mockResolvedValue(options);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const show = () => render(<QueryClientProvider client={client}>
    <RefundModal order={order} scope={scope} onClose={() => {}} onConfirm={vi.fn()} loading={false}/>
  </QueryClientProvider>);
  const view = show();
  openPartial();
  await preparePartial();
  expect(freshSubmit()).toBeEnabled();
  expect(screen.getByText('可退款餘額 60 TWD')).toBeVisible();
  get.mockRejectedValue(getStatus(status));
  await act(async () => { await client.invalidateQueries({ queryKey: optionsKey }); });
  await screen.findByRole('alert');
  expectOptionsHidden();
  expect(freshSubmit()).toBeDisabled();
  expect(client.getQueryData(optionsKey)).toBeNull();
  expect(post).not.toHaveBeenCalled();

  get.mockRejectedValue(getStatus(500));
  const retry = () => screen.getByRole('button', { name: '重試讀取退款資料' });
  fireEvent.click(retry());
  await waitFor(() => expect(client.getQueryState(optionsKey)?.error).toEqual(getStatus(500)));
  expectOptionsHidden();
  view.unmount();
  let release!: () => void;
  get.mockImplementationOnce(() => new Promise((_, reject) => {
    release = () => reject(getStatus(500));
  }));
  show();
  openPartial();
  await waitFor(() => expect(retry()).toBeDisabled());
  expectOptionsHidden();
  await act(async () => { release(); });
  await waitFor(() => expect(retry()).toBeEnabled());
  expectOptionsHidden();

  const old = options.data.data;
  get.mockResolvedValue({ status: 200, data: { success: true, data: { ...old, orderId: refundId } } });
  fireEvent.click(retry());
  // The parser's diagnostic is internal. A failed retry must keep the prior denial in force.
  await waitFor(() => expect(client.getQueryState(optionsKey)?.error).toHaveProperty('message', 'Refund options mismatch'));
  expect(client.getQueryData(optionsKey)).toBeNull();
  const alert = screen.getByRole('alert');
  expect(alert).toBeVisible();
  expect(alert.textContent).toBe('退款資料存取被拒絕，不顯示先前資料。');
  expect(screen.getByRole('dialog')).not.toHaveTextContent('Refund options mismatch');
  expectOptionsHidden();
  expect(freshSubmit()).toBeDisabled();
  expect(post).not.toHaveBeenCalled();
  const restored = { ...old, revision: 1, remainingAmount: '40',
    lines: [{ ...old.lines[0], remainingQuantity: '2', remainingAmount: '40' }],
    payments: [{ ...old.payments[0], remainingAmount: '40' }] };
  get.mockResolvedValue({ status: 200, data: { success: true, data: restored } });
  await waitFor(() => expect(retry()).toBeEnabled());
  fireEvent.click(retry());
  expect(await screen.findByText('可退款餘額 40 TWD')).toBeVisible();
  expect(screen.queryByText('CASH · 60')).not.toBeInTheDocument();
  expect(screen.getByText('CASH · 40')).toBeInTheDocument();
  expect(client.getQueryData(optionsKey)).toEqual(restored);
  expect(post).not.toHaveBeenCalled();
});

it('keeps an in-flight refund and its frozen UNKNOWN command when the options read is denied', async () => {
  get.mockResolvedValue(options);
  let rejectPost!: (reason: Error) => void;
  post.mockImplementationOnce(() => new Promise((_, reject) => { rejectPost = reject; }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const confirm = vi.fn();
  function Harness() {
    const [open, setOpen] = useState(true);
    return open ? <RefundModal order={order} scope={scope} onClose={() => setOpen(false)} onConfirm={confirm} loading={false}/>
      : <button onClick={() => setOpen(true)}>重新開啟退款</button>;
  }
  render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>);
  openPartial();
  await preparePartial();
  fireEvent.click(freshSubmit());
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  const original = post.mock.calls[0], saved = sessionStorage.getItem(key);
  expect(saved).not.toBeNull();
  get.mockRejectedValue(getStatus(403));
  await act(async () => { await client.invalidateQueries({ queryKey: optionsKey }); });
  await screen.findByRole('alert');
  expectOptionsHidden();
  expect(screen.getByRole('dialog')).toHaveAttribute('aria-busy', 'true');
  expect(screen.getByRole('button', { name: '關閉退款視窗' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '重送原退款命令' })).toBeDisabled();
  expect(sessionStorage.getItem(key)).toBe(saved);

  get.mockRejectedValue(getStatus(500));
  await act(async () => { rejectPost(new Error('synthetic lost response')); });
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('UNKNOWN'));
  expectOptionsHidden();
  fireEvent.click(screen.getByRole('button', { name: '關閉退款視窗' }));
  fireEvent.click(screen.getByRole('button', { name: '重新開啟退款' }));
  expectOptionsHidden();
  expect(sessionStorage.getItem(key)).toBe(saved);
  expect(post).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: '返回整單退款' })).toBeDisabled();
  const reauthorized = { ...options.data.data, remainingAmount: '40' };
  get.mockResolvedValue({ status: 200, data: { success: true, data: reauthorized } });
  const retry = await screen.findByRole('button', { name: '重試讀取退款資料' });
  await waitFor(() => expect(retry).toBeEnabled());
  fireEvent.click(retry);
  await screen.findByText('可退款餘額 40 TWD');
  expect(screen.getByRole('combobox', { name: '原付款' })).toBeDisabled();
  post.mockRejectedValueOnce(new Error('synthetic replay still unknown'));
  fireEvent.click(screen.getByRole('button', { name: '重送原退款命令' }));
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('UNKNOWN'));
  expect(post.mock.calls).toEqual([original, original]);
  expect(sessionStorage.getItem(key)).toBe(saved);
  expect(confirm).not.toHaveBeenCalled();
});


it('cannot restore pre-denial options with a late success while a denied POST is being reconciled', async () => {
  get.mockResolvedValue(options);
  let denyPost!: () => void;
  post.mockImplementationOnce(() => new Promise((_, reject) => {
    denyPost = () => reject({ response: { status: 403, data: {
      success: false, error: { code: 'FORBIDDEN', message: 'synthetic denial' },
    } } });
  }));
  mount();
  openPartial();
  await preparePartial();
  fireEvent.click(freshSubmit());
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));

  let lateSuccess!: () => void;
  let signal!: AbortSignal;
  get.mockImplementationOnce((_url, { signal: requestSignal }) => new Promise(resolve => {
    signal = requestSignal;
    lateSuccess = () => resolve(options);
  }));
  const previous = client.invalidateQueries({ queryKey: optionsKey });
  await waitFor(() => expect(signal?.aborted).toBe(false));
  get.mockRejectedValue(getStatus(500));
  await act(async () => { denyPost(); });
  await screen.findByText(/存取被拒絕/);
  expect(signal.aborted).toBe(true);
  await act(async () => { lateSuccess(); await previous; });
  await waitFor(() => expect(client.getQueryState(optionsKey)?.error).toEqual(getStatus(500)));
  expectOptionsHidden();
  expect(client.getQueryData(optionsKey)).toBeNull();
  expect(freshSubmit()).toBeDisabled();
  expect(sessionStorage.getItem(key)).toBeNull();
  expect(post).toHaveBeenCalledTimes(1);
});


it('cannot create another refund when the command selected by the recovery entry disappears', async () => {
  const commandId = crypto.randomUUID();
  sessionStorage.setItem(key, JSON.stringify({ path: '/pos/refund-commands', body: {
    commandId, payloadVersion: 2, orderId, amount: '20',
  } }));
  get.mockResolvedValue(options);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const confirm = vi.fn();
  render(<QueryClientProvider client={client}><RefundModal order={order} scope={scope} recoveryIntentSnapshot={JSON.stringify(readPendingPost(key, ['/pos/refund-commands']))}
    onClose={vi.fn()} onConfirm={confirm} loading={false}/></QueryClientProvider>);
  const retry = screen.getByRole('button', { name: '重送原退款命令' });
  await waitFor(() => expect(retry).toBeEnabled());
  sessionStorage.removeItem(key);
  fireEvent.click(retry);
  expect(await screen.findByText(/原退款命令已變更/)).toBeVisible();
  expect(screen.queryByRole('button', { name: '登記部分退款' })).not.toBeInTheDocument();
  expect(post).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
});

it('never posts an altered amount under the same saved order and command identity', async () => {
  const commandId = crypto.randomUUID();
  const original = { path: '/pos/refund-commands', body: { commandId, payloadVersion: 2, orderId, amount: '20', paymentId } };
  sessionStorage.setItem(key, JSON.stringify(original));
  get.mockResolvedValue(options);
  post.mockRejectedValue(new Error('no backend: should never reach this mock'));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const confirm = vi.fn();
  render(<QueryClientProvider client={client}><RefundModal order={order} scope={scope} recoveryIntentSnapshot={JSON.stringify(readPendingPost(key, ['/pos/refund-commands']))}
    onClose={vi.fn()} onConfirm={confirm} loading={false}/></QueryClientProvider>);
  const retry = screen.getByRole('button', { name: '重送原退款命令' });
  await waitFor(() => expect(retry).toBeEnabled());
  const drift = JSON.stringify({ ...original, body: { ...original.body, amount: '40', paymentId: productId } });
  sessionStorage.setItem(key, drift);
  await act(async () => fireEvent.click(retry));
  expect(post).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  expect(screen.getByText(/原退款命令已變更/)).toBeVisible();
  expect(sessionStorage.getItem(key)).toBe(drift);
});

it('does not post a saved body for another order under the regular refund entry', async () => {
  const commandId = crypto.randomUUID();
  const saved = (id: string) => JSON.stringify({ path: '/pos/refund-commands', body: {
    commandId, payloadVersion: 2, orderId: id, amount: '20',
  } });
  sessionStorage.setItem(key, saved(orderId));
  get.mockResolvedValue(options);
  post.mockRejectedValue(new Error('no backend: should never reach this mock'));
  mount();
  const retry = await screen.findByRole('button', { name: '重送原退款命令' });
  const drift = saved(paymentId);
  sessionStorage.setItem(key, drift);
  await act(async () => fireEvent.click(retry));
  expect(post).not.toHaveBeenCalled();
  expect(screen.getByText(/原退款命令已變更/)).toBeVisible();
  expect(sessionStorage.getItem(key)).toBe(drift);
});

it.each(['modified', 'missing'] as const)(
  'does not switch a regular-order replay to a %s saved refund',
  async (change) => {
    const commandId = crypto.randomUUID();
    const original = { ...frozenCommand, body: { ...frozenCommand.body, commandId } };
    sessionStorage.setItem(key, JSON.stringify(original));
    get.mockResolvedValue(options);
    post.mockRejectedValue(new Error('no backend: should never reach this mock'));
    const { confirm } = mount();
    // This is the ordinary today-orders entry: no selected-recovery prop.
    const retry = await screen.findByRole('button', { name: '重送原退款命令' });
    await screen.findByText('可退款餘額 60 TWD');
    const held = await screen.findByText(/20 元。命令/);
    expect(held).toBeVisible();
    expect(held).toHaveTextContent('20 元。命令 ' + commandId);
    expect(held).not.toHaveTextContent(original.body.reason);
    expect(retry).toBeEnabled();
    expect(post).not.toHaveBeenCalled();
    const drift = change === 'modified'
      ? JSON.stringify({ ...original, body: { ...original.body, amount: '40', paymentId: productId } })
      : null;
    if (drift === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, drift);
    await act(async () => fireEvent.click(retry));
    expect(post).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByText(/原退款命令已變更/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '登記部分退款' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '返回整單退款' })).toBeDisabled();
    expect(sessionStorage.getItem(key)).toBe(drift);
  },
);

it('keeps the same modal bound after its legitimate first partial refund has an unknown result', async () => {
  get.mockResolvedValue(options);
  post.mockRejectedValue(new Error('synthetic lost response'));
  const { confirm } = mount();
  openPartial();
  await preparePartial();
  fireEvent.click(freshSubmit());
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('UNKNOWN'));
  const original = post.mock.calls[0];
  const retry = screen.getByRole('button', { name: '重送原退款命令' });
  await act(async () => fireEvent.click(retry));
  expect(post.mock.calls).toEqual([original, original]);

  sessionStorage.removeItem(key);
  await act(async () => fireEvent.click(retry));
  expect(post.mock.calls).toEqual([original, original]);
  expect(screen.getByText(/原退款命令已變更/)).toBeVisible();
  expect(screen.getByRole('button', { name: '返回整單退款' })).toBeDisabled();
  expect(confirm).not.toHaveBeenCalled();
});

it('formal whole-order refund binds both remaining rows to one original payment and never calls legacy refund',async()=>{
  const id2='66666666-6666-4666-8666-666666666666', rf2='77777777-7777-4777-8777-777777777777', policyVersion='RC1:'+productId;
  get.mockResolvedValue({status:200,data:{success:true,data:{...options.data.data,policyVersion,remainingAmount:'40',
    lines:[itemId,id2].map(orderItemId=>({orderItemId,productId,remainingQuantity:'1',remainingAmount:'20'})),
    payments:[{paymentId,method:'CASH',remainingAmount:'40'}]}}});
  post.mockImplementation(async (_path,b)=>({status:201,data:{success:true,data:{status:'SUCCEEDED',commandId:b.commandId,payloadHash:'a'.repeat(64),resultVersion:2,
    result:{...b, refundId, method:'CASH',currency:'TWD',revision:2,remainingAmount:'0',occurredAt:'2026-12-03T02:00:00.000Z',businessDate:'2026-12-03',
      lines:[{orderItemId:itemId,refundId,quantity:'1',amount:'20'},{orderItemId:id2,refundId:rf2,quantity:'1',amount:'20'}]}}}}));
  const {confirm}=mount({...order,financePolicyVersion:policyVersion});
  fireEvent.change(await screen.findByLabelText('整單退款原因'),{target:{value:'RC1 full'}});
  fireEvent.click(screen.getByRole('button',{name:'確認整單退款'}));
  expect(await screen.findByRole('status')).toHaveTextContent('已登記退款 40 元，可退款餘額 0');
  expect(post).toHaveBeenCalledOnce(); expect(post.mock.calls[0][1]).toMatchObject({wholeOrder:true,amount:'40',paymentId,orderItemId:itemId});
  expect(sessionStorage.getItem(key)).toBeNull();expect(confirm).not.toHaveBeenCalled();
});

const frozenCommand = {
  path: '/pos/refund-commands',
  body: {
    commandId: '88888888-8888-4888-8888-888888888888', payloadVersion: 2, orderId,
    policyVersion: 'TEST_ONLY_V1', expectedRevision: 0, orderItemId: itemId, paymentId,
    amount: '20', quantity: '1', reason: '合成原因',
  },
};
const matching = {
  commandId: frozenCommand.body.commandId, status: 'SUCCEEDED', payloadHash: 'b'.repeat(64), resultVersion: 2,
  result: {
    orderId, orderItemId: itemId, paymentId, amount: '20', quantity: '1', policyVersion: 'TEST_ONLY_V1',
    refundId, method: 'CASH', currency: 'TWD', revision: 1, remainingAmount: '40',
    businessDate: '2026-12-03', occurredAt: '2026-12-03T02:01:00.000Z', reason: 'private-reason',
  },
};
const readUrl = frozenCommand.path + '/' + frozenCommand.body.commandId;
const savedOriginal = JSON.stringify(frozenCommand);
async function mountSaved() {
  get.mockResolvedValue(options);
  sessionStorage.setItem(key, savedOriginal);
  const state = mount();
  await screen.findByText('可退款餘額 60 TWD');
  const lookup = screen.getByRole('button', { name: '查回原退款' });
  const replay = screen.getByRole('button', { name: '重送原退款命令' });
  expect(get).toHaveBeenCalledTimes(1);
  expect(post).not.toHaveBeenCalled();
  return { ...state, lookup, replay };
}

it('reads the exact frozen refund on demand without posting or claiming success until a verified manual replay', async () => {
  const { lookup, replay, close, confirm } = await mountSaved();
  let release!: () => void;
  get.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ status: 200, data: { success: true, data: matching } });
  }));
  lookup.focus();
  fireEvent.click(lookup);
  fireEvent.click(lookup);
  fireEvent.click(replay);
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(get).toHaveBeenCalledTimes(2);
  expect(get).toHaveBeenLastCalledWith(readUrl, expect.objectContaining({ headers: { 'Cache-Control': 'no-store' } }));
  expect(lookup).toBeDisabled();
  expect(replay).toBeDisabled();
  expect(screen.getByRole('dialog')).toHaveAttribute('aria-busy', 'true');
  expect(close).not.toHaveBeenCalled();
  await act(async () => release());
  expect(screen.getByRole('status')).toHaveTextContent('查回無法比對全部內容');
  expect(screen.queryByText(/已登記退款|private-reason/)).not.toBeInTheDocument();
  expect(post).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(key)).toBe(savedOriginal);
  post.mockResolvedValueOnce({ status: 201, data: { success: true, data: matching } });
  fireEvent.click(replay);
  await screen.findByText(/已登記退款 20 元/);
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(frozenCommand.path, frozenCommand.body);
  expect(sessionStorage.getItem(key)).toBeNull();
  expect(confirm).not.toHaveBeenCalled();
});

it('keeps UNKNOWN and the same body after a read miss, without an automatic write', async () => {
  const { lookup, replay } = await mountSaved();
  get.mockResolvedValueOnce({ status: 200, data: { success: true,
    data: { status: 'UNKNOWN', commandId: frozenCommand.body.commandId } } });
  fireEvent.click(lookup);
  await screen.findByText(/尚未查到退款紀錄/);
  expect(replay).toBeEnabled();
  expect(post).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(key)).toBe(savedOriginal);
});

it.each([
  { ...matching, commandId: refundId },
  { ...matching, resultVersion: 3 },
  { ...matching, payloadHash: 'not-a-digest' },
  { ...matching, result: { ...matching.result, orderId: refundId } },
  { ...matching, result: { ...matching.result, paymentId: refundId } },
  { ...matching, result: { ...matching.result, orderItemId: refundId } },
  { ...matching, result: { ...matching.result, policyVersion: 'RC1:' + productId } },
  { ...matching, result: { ...matching.result, revision: 2 } },
  { ...matching, result: { ...matching.result, amount: '20.0001' } },
  { ...matching, result: { ...matching.result, quantity: '2' } },
])('keeps a mismatched or unreadable GET frozen, case %#', async data => {
  const { lookup, replay } = await mountSaved();
  get.mockResolvedValueOnce({ status: 200, data: { success: true, data } });
  fireEvent.click(lookup);
  await screen.findByText(/查回結果與原退款命令無法核對/);
  expect(replay).toBeDisabled();
  expect(lookup).toBeEnabled();
  expect(sessionStorage.getItem(key)).toBe(savedOriginal);
  expect(post).not.toHaveBeenCalled();
});

it.each([401, 403])('keeps the original key and hides options on a %i lookup denial', async status => {
  const { lookup, replay } = await mountSaved();
  get.mockRejectedValueOnce(getStatus(status));
  fireEvent.click(lookup);
  await screen.findByText(/存取被拒絕/);
  expectOptionsHidden();
  expect(lookup).toBeDisabled();
  expect(replay).toBeDisabled();
  expect(sessionStorage.getItem(key)).toBe(savedOriginal);
  expect(post).not.toHaveBeenCalled();
});

it.each(['session', 'scope ABA', 'edited command'])('discards a late GET after %s', async change => {
  const { lookup } = await mountSaved();
  let release!: () => void;
  get.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ status: 200, data: { success: true, data: matching } });
  }));
  fireEvent.click(lookup);
  const replacement = JSON.stringify({ ...frozenCommand, body: { ...frozenCommand.body, reason: '更改' } });
  await act(async () => {
    if (change === 'edited command') sessionStorage.setItem(key, replacement);
    if (change === 'session') localStorage.setItem('pos_accessToken', 'different-synthetic-session');
    if (change === 'scope ABA') {
      checkoutSession.setState({ scope: 'other' });
      checkoutSession.setState({ scope });
    }
    release();
  });
  expect(screen.queryByText(/查到同鍵紀錄|已登記退款/)).not.toBeInTheDocument();
  expect(sessionStorage.getItem(key)).toBe(change === 'edited command' ? replacement : savedOriginal);
  expect(post).not.toHaveBeenCalled();
});

it('holds a known conflict without a lookup or write', async () => {
  sessionStorage.setItem(key, JSON.stringify({ ...frozenCommand, conflict: true }));
  get.mockResolvedValue(options);
  mount();
  await screen.findByText('可退款餘額 60 TWD');
  expect(screen.queryByRole('button', { name: '查回原退款' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '重送原退款命令' })).toBeDisabled();
  expect(post).not.toHaveBeenCalled();
});

it.each([
  { status: 200, data: matching },
  { status: 201, data: { ...matching, commandId: refundId } },
  { status: 201, data: { ...matching, result: { ...matching.result, amount: '20.0001' } } },
  { status: 201, data: { commandId: matching.commandId, status: 'UNKNOWN' } },
])('never clears an unverified POST response, case %#', async ({ status, data }) => {
  const { replay } = await mountSaved();
  post.mockResolvedValueOnce({ status, data: { success: true, data } });
  fireEvent.click(replay);
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('UNKNOWN'));
  expect(sessionStorage.getItem(key)).toBe(savedOriginal);
  expect(post).toHaveBeenCalledTimes(1);
});

it('keeps a replay on contradictory command metadata and never renders a raw server message', async () => {
  const { replay } = await mountSaved();
  post.mockRejectedValueOnce({ response: { status: 409, data: { success: false, error: {
    code: 'STALE_REVISION', message: 'private-note',
    command: { code: 'UNKNOWN', outcomeStatus: 'UNKNOWN', retryability: 'QUERY_SAME_COMMAND', requestId: 'test' },
  } } } });
  fireEvent.click(replay);
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('UNKNOWN'));
  expect(sessionStorage.getItem(key)).toBe(savedOriginal);
  expect(screen.queryByText(/private-note/)).not.toBeInTheDocument();
});

it('retains a malformed stored amount without querying or reposting that command', async () => {
  const malformed = JSON.stringify({ ...frozenCommand, body: { ...frozenCommand.body, amount: '20.00001' } });
  sessionStorage.setItem(key, malformed);
  get.mockResolvedValue(options);
  mount();
  await screen.findByText('可退款餘額 60 TWD');
  expect(screen.getByText(/金額待核對。命令/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '查回原退款' }));
  await screen.findByText(/原退款命令已變更或無法讀取/);
  fireEvent.click(screen.getByRole('button', { name: '重送原退款命令' }));
  await screen.findByText(/原退款命令格式無法核對/);
  expect(get).toHaveBeenCalledTimes(1);
  expect(post).not.toHaveBeenCalled();
  expect(screen.queryByText(/20\.00001/)).not.toBeInTheDocument();
  expect(sessionStorage.getItem(key)).toBe(malformed);
});

it('does not offer a refund from an unfinished options lookup', async () => {
  get.mockResolvedValue({ ...options, status: 202 });
  mount();
  openPartial();
  await screen.findByRole('alert');
  expectOptionsHidden();
  expect(freshSubmit()).toBeDisabled();
  expect(post).not.toHaveBeenCalled();
});
