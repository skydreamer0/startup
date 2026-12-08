import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import PaymentModal from '../components/PaymentModal';
import { useCartStore } from '../store/cartStore';
import { PosProduct } from '../api/pos';

const product: PosProduct = {
  id: 'p1',
  name: 'Panadol',
  sku: 'PAN',
  retailPrice: 100,
  stockQuantity: 20,
};

beforeEach(() => {
  useCartStore.setState({
    items: [{ product, quantity: 2, discountRate: 0 }],
    orderDiscountAmount: 0,
    orderDiscountNote: '',
    paymentMethod: 'CASH',
    currentSalesStaffId: null,
  });
});

describe('PaymentModal', () => {
  it('shows readable payment labels and total', () => {
    render(<PaymentModal onConfirm={vi.fn()} onClose={vi.fn()} loading={false} />);

    expect(screen.getByRole('heading', { name: '確認結帳' })).toBeInTheDocument();
    expect(screen.getByText('$200 元')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '現金' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '信用卡' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '確認付款' })).toBeInTheDocument();
  });

  it('does not double-submit while loading', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<PaymentModal onConfirm={onConfirm} onClose={vi.fn()} loading />);

    const confirmButton = screen.getByRole('button', { name: '付款處理中...' });
    expect(confirmButton).toBeDisabled();
    await user.click(confirmButton);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('keeps cash checkout disabled until tendered amount covers the total', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<PaymentModal onConfirm={onConfirm} onClose={vi.fn()} loading={false} />);

    const confirmButton = screen.getByRole('button', { name: '確認付款' });
    expect(confirmButton).toBeDisabled();

    await user.type(screen.getByRole('spinbutton'), '199');
    expect(confirmButton).toBeDisabled();

    await user.clear(screen.getByRole('spinbutton'));
    await user.type(screen.getByRole('spinbutton'), '200');
    expect(confirmButton).toBeEnabled();

    await user.click(confirmButton);
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('shows cash change after tendered amount exceeds total', async () => {
    const user = userEvent.setup();
    render(<PaymentModal onConfirm={vi.fn()} onClose={vi.fn()} loading={false} />);

    await user.type(screen.getByRole('spinbutton'), '250');

    expect(screen.getByText(/\$50/)).toBeInTheDocument();
  });

  it('allows non-cash checkout without tendered amount', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<PaymentModal onConfirm={onConfirm} onClose={vi.fn()} loading={false} />);

    await user.click(screen.getByRole('button', { name: 'LINE Pay' }));
    const confirmButton = screen.getByRole('button', { name: '確認付款' });

    expect(confirmButton).toBeEnabled();
    await user.click(confirmButton);
    expect(onConfirm).toHaveBeenCalledOnce();
  });
});

it('shows fractional subtotal, discount, total and change without posting or changing the underlying cart', async () => {
  const user = userEvent.setup(), confirm = vi.fn();
  useCartStore.setState({ items: [{ product: { ...product, retailPrice: 20.50 }, quantity: 3, discountRate: 0 }], orderDiscountAmount: 0.03 });
  render(<PaymentModal onConfirm={confirm} onClose={vi.fn()} loading={false} />);
  expect(screen.getByText('小計：$61.5 元')).toBeInTheDocument();
  expect(screen.getByText('折扣：-$0.03 元')).toBeInTheDocument();
  expect(screen.getByText('$61.47 元')).toBeInTheDocument();
  await user.clear(screen.getByRole('spinbutton'));
  await user.type(screen.getByRole('spinbutton'), '100');
  expect(screen.getByText('找零：$38.53 元')).toBeInTheDocument();
  expect(confirm).not.toHaveBeenCalled();
});

it('accepts exact four-place cash units without accepting even a rounded-up or over-precise underpayment', async () => {
  const user = userEvent.setup(), onConfirm = vi.fn();
  useCartStore.setState({ items: [{ product: { ...product, retailPrice: '1.10' }, quantity: 3, discountRate: 0 }] });
  render(<PaymentModal onConfirm={onConfirm} onClose={vi.fn()} loading={false} />);
  const field = screen.getByRole('spinbutton'), confirm = screen.getByRole('button', { name: '確認付款' });
  expect(screen.getByText('$3.3 元')).toBeInTheDocument();
  for (const value of ['3.29', '3.2999', '3.299999999999999999', '']) {
    await user.clear(field);
    if (value) await user.type(field, value);
    expect(confirm).toBeDisabled();
  }
  await user.type(field, '3.30');
  expect(confirm).toBeEnabled();
  expect(screen.getByText('找零：$0 元')).toBeInTheDocument();
  await user.click(confirm);
  expect(onConfirm).toHaveBeenCalledOnce();
});

it('uses the exact discounted total and rejects one unit below it at storage scale', async () => {
  const user = userEvent.setup();
  useCartStore.setState({
    items: [{ product: { ...product, retailPrice: '2.50' }, quantity: 3, discountRate: 1.24 }],
    orderDiscountAmount: 0.0013,
  });
  // 2.50 × (1 − 0.0124) × 3 − 0.0013 = 7.4057 at decimal(12,4).
  render(<PaymentModal onConfirm={vi.fn()} onClose={vi.fn()} loading={false} />);
  const field = screen.getByRole('spinbutton'), confirm = screen.getByRole('button', { name: '確認付款' });
  expect(screen.getByText('$7.4057 元')).toBeInTheDocument();
  await user.clear(field);
  await user.type(field, '7.4056');
  expect(confirm).toBeDisabled();
  await user.clear(field);
  await user.type(field, '7.4057');
  expect(confirm).toBeEnabled();
  expect(screen.getByText('找零：$0 元')).toBeInTheDocument();
  await user.clear(field);
  await user.type(field, '8.0058');
  expect(screen.getByText('找零：$0.6001 元')).toBeInTheDocument();
});

it('does not infer a lower payable total from a rounded display for a legacy unrepresentable draft', async () => {
  const user = userEvent.setup();
  useCartStore.setState({
    items: [{ product: { ...product, retailPrice: '1.0001' }, quantity: 1, discountRate: 0.005 }],
  });
  render(<PaymentModal onConfirm={vi.fn()} onClose={vi.fn()} loading={false} />);
  expect(screen.getByText('$1 元')).toBeInTheDocument();
  const field = screen.getByRole('spinbutton'), confirm = screen.getByRole('button', { name: '確認付款' });
  await user.clear(field);
  await user.type(field, '1');
  expect(confirm).toBeDisabled();
});
