import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import type { KeyboardEvent as ReactKey } from 'react';
import { useModalButtonGuard } from '../hooks/useScannerSafeButtons';
import PaymentModal from '../components/PaymentModal';
import SplitPaymentModal from '../components/SplitPaymentModal';
import StaffSwitchModal from '../components/StaffSwitchModal';
import ShiftReportModal from '../components/ShiftReportModal';
import { useCartStore } from '../store/cartStore';
import { useCheckoutRecoveryStore } from '../store/checkoutRecoveryStore';
import type { ShiftReport } from '../api/pos';

const staff = { id: 's2', fullName: '合成人員', email: 'fake@example.test', employeeCode: '78932' };
const report: ShiftReport = {
  shiftId: 'synthetic-shift', staffName: staff.fullName, openedAt: '2026-12-01T00:00:00Z',
  closedAt: '2026-12-01T14:30:00Z', openingCash: 10, closingCash: 9.9901, orderCount: 1,
  refundCount: 1, grossSales: 3.3, discountTotal: 0.05, refundTotal: 3.3099,
  netTotal: -0.0099, paymentBreakdown: { CASH: -0.0099 }, cashBalance: 9.9901,
};
const getReport = vi.fn(async () => ({ data: { data: report } }));
vi.mock('../api/pos', () => ({ posApi: { getShiftReport: () => getReport() } }));

beforeEach(() => {
  useCheckoutRecoveryStore.setState({ scope: null, pending: null });
  const product = { id: 'p1', name: '合成商品', sku: 'SYNTHETIC', retailPrice: 25, stockQuantity: 2 };
  useCartStore.setState({ items: [{ product, quantity: 1, discountRate: 0 }], paymentMethod: 'CASH',
    orderDiscountAmount: 0, currentSalesStaffId: 's1' });
});
afterEach(() => { cleanup(); onlineManager.setOnline(true); getReport.mockReset(); vi.restoreAllMocks(); });

it('does not select a different payment method from an Enter-terminated scan on a method button', async () => {
  const user = userEvent.setup();
  render(<PaymentModal onConfirm={vi.fn()} onClose={vi.fn()} loading={false} />);
  const card = screen.getByRole('button', { name: '信用卡' });
  card.focus();
  await user.keyboard('891234{Enter}');
  expect(useCartStore.getState().paymentMethod).toBe('CASH');
  await user.keyboard('{Enter}');
  expect(useCartStore.getState().paymentMethod).toBe('CARD');
});

it('balanced split payment never accepts scanner suffix as a confirm click, but normal Enter still works', async () => {
  const user = userEvent.setup(), onConfirm = vi.fn();
  render(<SplitPaymentModal onConfirm={onConfirm} onClose={vi.fn()} loading={false} />);
  const confirm = screen.getByRole('button', { name: '確認付款' });
  expect(confirm).toBeEnabled();
  confirm.focus();
  await user.keyboard('891234{Enter}');
  expect(onConfirm).not.toHaveBeenCalled();
  await user.keyboard('{Enter}');
  expect(onConfirm).toHaveBeenCalledOnce();
});

it('keeps split payment open while the IME is consuming Escape', () => {
  const onClose = vi.fn();
  render(<SplitPaymentModal onConfirm={vi.fn()} onClose={onClose} loading={false} />);
  const amount = screen.getByRole('spinbutton');
  fireEvent.keyDown(amount, { key: 'Escape', isComposing: true });
  fireEvent.keyDown(amount, { key: 'Escape', keyCode: 229 });
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(amount, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledOnce();
});

it('an F6 scan on a focused staff row cannot silently change the sales person', async () => {
  const user = userEvent.setup(), onSelect = vi.fn();
  render(<StaffSwitchModal staffList={[staff]} onSelect={onSelect} onClose={vi.fn()} currentStaffId="s1" />);
  const row = screen.getByRole('button', { name: /合成人員/ });
  row.focus();
  await user.keyboard('78932{Enter}');
  expect(onSelect).not.toHaveBeenCalled();
  await user.click(row);
  expect(onSelect).toHaveBeenCalledExactlyOnceWith('s2');
});

async function openReport() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const paper = document.implementation.createHTMLDocument();
  const print = vi.fn();
  const popup = vi.spyOn(window, 'open').mockReturnValue({ document: paper, print, close: vi.fn() } as unknown as Window);
  render(<QueryClientProvider client={client}><ShiftReportModal shiftId={report.shiftId} onClose={vi.fn()} /></QueryClientProvider>);
  const printButton = await screen.findByRole('button', { name: /列印報表/ });
  return { popup, printButton };
}
it('F8 never treats the end of a scan as an instruction to print', async () => {
  const user = userEvent.setup();
  const { popup, printButton } = await openReport();
  printButton.focus();
  await user.keyboard('891234{Enter}');
  expect(popup).not.toHaveBeenCalled();
  await user.keyboard('{Enter}');
  expect(popup).toHaveBeenCalledOnce();
});

function renderCachedReport() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  client.setQueryData(['shift-report', report.shiftId], { ...report, staffName: '舊報表不應顯示' });
  render(<QueryClientProvider client={client}><ShiftReportModal shiftId={report.shiftId} onClose={vi.fn()} /></QueryClientProvider>);
}

it('F8 never prints cached totals during a slow refresh or a failed read; a verified zero remains zero', async () => {
  let reject!: (error: Error) => void;
  getReport.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  getReport.mockResolvedValueOnce({ data: { data: { ...report, grossSales: 0 } } });
  renderCachedReport();
  expect(screen.queryByText('舊報表不應顯示')).toBeNull();
  expect(screen.queryByRole('button', { name: /列印報表/ })).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('更新');
  await act(async () => { reject(new Error('synthetic timeout')); });
  expect(await screen.findByRole('alert')).toHaveTextContent('無法讀取');
  expect(screen.queryByRole('button', { name: /列印報表/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新讀取' }));
  expect(await screen.findByText('$0')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /列印報表/ })).toBeEnabled();
});

it('F8 distinguishes a paused offline read from both zero and a verified report', () => {
  onlineManager.setOnline(false);
  renderCachedReport();
  expect(screen.queryByText('舊報表不應顯示')).toBeNull();
  expect(screen.queryByRole('button', { name: /列印報表/ })).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('離線');
});

it('F8 hides the previous document on a failed refresh before any retry', async () => {
  getReport.mockRejectedValueOnce(new Error('synthetic read failure'));
  renderCachedReport();
  await screen.findByText(/載入失敗|無法讀取/);
  expect(screen.queryByRole('button', { name: /列印報表/ })).toBeNull();
  expect(screen.queryByText('舊報表不應顯示')).toBeNull();
});

it('F8 stops printing immediately on disconnect and waits for a fresh read on reconnect', async () => {
  const { printButton, popup } = await openReport();
  let fail!: (error: Error) => void;
  getReport.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  act(() => {
    onlineManager.setOnline(false);
    // Click before React's next paint: do not trust the old DOM just because it is visible.
    fireEvent.click(printButton);
  });
  expect(popup).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: /列印報表/ })).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('離線');
  await act(async () => { onlineManager.setOnline(true); });
  expect(getReport).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button', { name: /列印報表/ })).toBeNull();
  await act(async () => { fail(new Error('synthetic reconnect failure')); });
  expect(await screen.findByRole('alert')).toHaveTextContent('無法讀取');
  expect(screen.queryByRole('button', { name: /列印報表/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新讀取' }));
  expect(await screen.findByRole('button', { name: /列印報表/ })).toBeEnabled();
  expect(getReport).toHaveBeenCalledTimes(3);
});

it.each([[229, 32, 0], [32, 229, 0], [32, 32, 1]])(
  'space keydown %d / keyup %d: only a deliberate non-IME activation can click',
  (down, up, expected) => {
    vi.useFakeTimers();
    try {
      const action = vi.fn();
      const { container } = render(<button onClick={action}>合成確認</button>);
      const button = screen.getByRole('button');
      button.focus();
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      const { result } = renderHook(() => useModalButtonGuard({ current: container as HTMLDivElement }));
      // Pure hook fixture: jsdom keyboard events themselves are not trusted input.
      const space = (keyCode: number) => ({
        key: ' ', target: button, timeStamp: 123, nativeEvent: { keyCode, isTrusted: true, isComposing: false },
        preventDefault: vi.fn(), stopPropagation: vi.fn(),
      }) as unknown as ReactKey<HTMLDivElement>;
      result.current.onKeyDownCapture(space(down));
      result.current.onKeyUpCapture(space(up));
      act(() => { vi.runOnlyPendingTimers(); });
      expect(action).toHaveBeenCalledTimes(expected);
    } finally {
      vi.useRealTimers();
    }
  },
);
