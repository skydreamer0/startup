import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ShiftReport } from '../api/pos';
import ShiftReportModal from '../components/ShiftReportModal';

afterEach(() => { vi.restoreAllMocks(); });

const shift: ShiftReport = {
  shiftId: 'synthetic-shift', staffName: '合成收銀員', openedAt: '2026-02-01T00:00:00Z',
  closedAt: null, openingCash: 0, closingCash: null, orderCount: 1, refundCount: 1,
  grossSales: 120.5, discountTotal: 0, refundTotal: 60.25, netTotal: 60.25,
  paymentBreakdown: { CARD: 60.25 }, cashBalance: 0,
};

function checkReport(report: ShiftReport, amounts: Record<string, string>) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  client.setQueryData(['shift-report', report.shiftId], report);
  const page = document.implementation.createHTMLDocument();
  const print = vi.fn();
  vi.spyOn(window, 'open').mockReturnValue({ document: page, print, close: vi.fn() } as unknown as Window);
  render(<QueryClientProvider client={client}>
    <ShiftReportModal shiftId={report.shiftId} onClose={vi.fn()} />
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole('button', { name: /列印報表/ }));
  expect(print).toHaveBeenCalledOnce();
  const lines = page.body.textContent!.split('\n').map(line => line.trim());
  for (const [label, amount] of Object.entries(amounts)) {
    expect.soft(screen.getByText(label).nextElementSibling?.textContent, label).toBe(amount);
    expect.soft(lines).toContain(label + '：' + amount);
  }
}

it('reports a card sale of 120.50 less a 60.25 refund without rounding either side to a dollar', () => {
  checkReport(shift, {
    毛銷售額: '$120.5', 退款合計: '-$60.25', 淨銷售額: '$60.25', 信用卡: '$60.25', 現金應在: '$0',
  });
});

it('retains a refund-only shift’s negative cash tender and four-place counted balance', () => {
  checkReport({
    ...shift, orderCount: 0, grossSales: 0, refundTotal: 0.0001, netTotal: -0.0001,
    paymentBreakdown: { CASH: -0.0001 }, openingCash: 50, cashBalance: 49.9999,
    closedAt: '2026-02-01T06:00:00Z', closingCash: 49.9998,
  }, {
    毛銷售額: '$0', 退款合計: '-$0.0001', 淨銷售額: '-$0.0001', 現金: '-$0.0001',
    開班現金: '$50', 現金應在: '$49.9999', 實際現金: '$49.9998',
  });
});

it('keeps integer payments, fractional discounts, and zero without a negative sign', () => {
  checkReport({
    ...shift, grossSales: 100, discountTotal: 0.125, refundCount: 0, refundTotal: 0, netTotal: 100,
    paymentBreakdown: { CASH: 20, CARD: 80 }, openingCash: 12.0001, cashBalance: 32.0001,
  }, {
    毛銷售額: '$100', 折扣合計: '-$0.125', 退款合計: '$0', 淨銷售額: '$100', 現金: '$20',
    信用卡: '$80', 開班現金: '$12.0001', 現金應在: '$32.0001',
  });
});
