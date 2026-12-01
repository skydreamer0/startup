import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ProductCard from '../components/ProductCard';
import { useCartStore } from '../store/cartStore';
import { PosProduct } from '../api/pos';

const baseProduct: PosProduct = {
  id: 'p1',
  name: 'Panadol',
  sku: 'PAN',
  retailPrice: 100,
  stockQuantity: 20,
};

beforeEach(() => {
  useCartStore.setState({
    items: [],
    orderDiscountAmount: 0,
    orderDiscountNote: '',
    paymentMethod: 'CASH',
    currentSalesStaffId: null,
  });
});

describe('ProductCard', () => {
  it('adds the product to the cart when clicked', async () => {
    const user = userEvent.setup();
    render(<ProductCard product={baseProduct} />);

    await user.click(screen.getByRole('button', { name: /Panadol/ }));

    expect(useCartStore.getState().items).toHaveLength(1);
    expect(useCartStore.getState().items[0].product.id).toBe('p1');
  });

  it('disables out-of-stock products and does not add them to the cart', async () => {
    const user = userEvent.setup();
    render(<ProductCard product={{ ...baseProduct, stockQuantity: 0 }} />);

    const button = screen.getByRole('button', { name: /Panadol/ });
    expect(button).toBeDisabled();
    await user.click(button);

    expect(useCartStore.getState().items).toHaveLength(0);
  });

  it('distinguishes positive physical stock from lots that can be issued', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<ProductCard product={{ ...baseProduct, eligibleReleasedQuantity: 0 }} />);
    expect(screen.getByText('帳面 20 件')).toBeVisible();
    expect(screen.getByText('可出庫候選 0 件')).toBeVisible();
    expect(screen.getByRole('button')).toBeDisabled();
    rerender(<ProductCard product={{ ...baseProduct, eligibleReleasedQuantity: 1 }} />);
    await user.dblClick(screen.getByRole('button'));
    expect(useCartStore.getState().items[0].quantity).toBe(1);
    expect(useCartStore.getState().addItem(baseProduct)).toBe(false);
    expect(useCartStore.getState().addPackage(baseProduct, 2)).toBe(false);
    expect(useCartStore.getState().items[0].quantity).toBe(1);
  });

  it('shows the low-stock quantity when stock is at or below safety stock', () => {
    render(<ProductCard product={{ ...baseProduct, stockQuantity: 3, safetyStock: 5 }} />);

    expect(screen.getByText(/3/)).toBeInTheDocument();
  });
});
