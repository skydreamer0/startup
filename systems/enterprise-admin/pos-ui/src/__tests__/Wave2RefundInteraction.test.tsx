import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import RefundModal from '../components/RefundModal';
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
const options = { data: { success: true, data: {
    orderId, revision: 0, policyVersion: 'TEST_ONLY_V1', currency: 'TWD', remainingAmount: '60',
    lines: [{ orderItemId: itemId, productId, remainingQuantity: '3', remainingAmount: '60' }],
    payments: [{ paymentId, method: 'CASH', remainingAmount: '60' }],
  } } };
let client: QueryClient;
function mount() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const close = vi.fn(), confirm = vi.fn().mockResolvedValue(undefined);
  render(<QueryClientProvider client={client}><RefundModal order={order} scope={scope} onClose={close} onConfirm={confirm} loading={false}/></QueryClientProvider>);
  return { close, confirm };
}
afterEach(() => { cleanup(); client?.clear(); sessionStorage.removeItem(key); vi.resetAllMocks(); });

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
  await act(async () => complete({ data: { success: true, data: {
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
