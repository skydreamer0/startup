import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import ReceiptModal from '../components/ReceiptModal';

describe('ReceiptModal', () => {
  it('shows a readable checkout success summary', () => {
    render(
      <ReceiptModal
        order={{
          id: 'o1',
          orderNumber: 'ORD-001',
          totalAmount: 250,
          paymentMethod: 'CARD',
          items: [],
        }}
        onClose={vi.fn()}
        onPrint={vi.fn()}
      />,
    );

    expect(screen.getByRole('heading', { name: '結帳完成' })).toBeInTheDocument();
    expect(screen.getByText('ORD-001')).toBeInTheDocument();
    expect(screen.getByText('$250 元')).toBeInTheDocument();
    expect(screen.getByText('付款方式：信用卡')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '列印收據' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '下一筆交易' })).toBeInTheDocument();
  });
});

it.each([['61.4700', '$61.47 元'], ['0.0001', '$0.0001 元'], ['not-an-amount', '$未知 元']])(
  'preserves the original decimal amount %s or shows unknown instead of inventing a value', (amount, display) => {
    render(<ReceiptModal order={{ id: 'o', orderNumber: 'ORD-2', totalAmount: amount, paymentMethod: 'CASH', items: [] }}
      onClose={vi.fn()} onPrint={vi.fn()} />);
    expect(screen.getByRole('dialog', { name: '結帳完成' })).toHaveFocus();
    expect(screen.getByText(display)).toBeInTheDocument();
  },
);


it('uses the same inclusive 300ms gap and minimum length as the scanner without changing native activation', () => {
  render(<ReceiptModal order={{ id: 'o', orderNumber: 'ORD-3', totalAmount: '61.47', paymentMethod: 'CASH', items: [] }}
    onClose={vi.fn()} onPrint={vi.fn()} />);
  const print = screen.getByRole('button', { name: '列印收據' });
  print.focus();
  function press(key: string, timeStamp: number, repeat = false) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, repeat });
    Object.defineProperty(event, 'timeStamp', { value: timeStamp });
    return fireEvent(print, event);
  }
  expect(press('Enter', 0)).toBe(true);
  expect(press(' ', 5)).toBe(false); // Native activation is deferred until after a genuine key release.
  for (const [at, char] of [[10, 'A'], [310, 'B'], [610, 'C']] as const) press(char, at);
  expect(press('Enter', 910)).toBe(false);
  expect(press('Enter', 911, true)).toBe(false);
  for (const char of 'ABC') press(char, 1000);
  expect(press('Enter', 1301)).toBe(true);
  for (const char of 'AB') press(char, 1600);
  expect(press('Enter', 1700)).toBe(true);
  for (const [at, char] of [[2000, ' '], [2010, ' '], [2020, 'A'], [2030, 'Control'], [2040, ']'], [2050, 'B']] as const) press(char, at);
  expect(press('Enter', 2060)).toBe(false);
});

it('shows original split payments with exact fractional amounts', () => {
  render(<ReceiptModal order={{ id: 'o', orderNumber: 'ORD-4', totalAmount: '10', paymentMethod: 'CASH', items: [],
    payments: [{ method: 'CASH', amount: '4.0001' }, { method: 'CARD', amount: '5.9999' }] }}
    onClose={vi.fn()} onPrint={vi.fn()} />);
  const rows = screen.getByRole('group', { name: '原單付款明細' });
  expect(rows).toHaveTextContent('現金 $4.0001 元');
  expect(rows).toHaveTextContent('信用卡 $5.9999 元');
  expect(screen.queryByText('付款方式：現金')).toBeNull();
});
