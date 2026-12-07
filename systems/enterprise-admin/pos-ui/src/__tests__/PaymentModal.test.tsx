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
