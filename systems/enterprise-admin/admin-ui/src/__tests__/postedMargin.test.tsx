import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPostedMargin } from '../api/postedMargin';
import { AuthContext, type AuthContextType } from '../hooks/authContext';
import MarginAnalysisPage from '../pages/Reports/MarginAnalysisPage';
import SalesRankingPage from '../pages/Reports/SalesRankingPage';

type Params = Parameters<typeof getPostedMargin>[0];
type Request = { params: Params; signal: AbortSignal };
const { get } = vi.hoisted(() => ({ get: vi.fn<(path: string, options: Request) => Promise<{ data: unknown }>>() }));
vi.mock('../api/client', () => ({ default: { get } }));
const route = '/reports/posted-margin';
const metrics = {
  sales: '20', refunded: '0', revenue: '20', saleCost: '8', returnCost: '0', cogs: '8', margin: '12',
  openingCapital: '40', capital: '32', turnover: '0.2222', inactiveCapital: '0',
};
function response(params: Params) {
  return { success: true, data: {
    ...params, basis: 'POSTED_V1', observedAt: '2026-03-02T00:00:00.000Z', complete: true, total: 1,
    summary: { ...metrics, paid: '20', paidBack: '0', netCash: '20', missingProducts: 0, stockMismatches: 0,
      unresolvedOrders: 0, pendingUnpaidOrders: 0, matchedDays: 1, changedDays: 0, unclosedDays: 0, reconciled: true },
    items: [{ ...metrics, id: 'id', sku: 'SKU-1', name: '合成商品', quantity: '2', marginPct: '60', stockMismatch: false }],
  } };
}

const clients: QueryClient[] = [];
const label = '核對已過帳毛利與庫存';
const pending = new Promise<never>(() => {});
function setup(element: ReactElement, deny?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
  clients.push(client);
  const auth: AuthContextType = {
    user: { id: 'reader', email: 'fixture@example.invalid', fullName: 'Reader', roles: [], permissions: ['read:reports'] },
    loading: false, login: vi.fn(), demoLogin: vi.fn(), logout: vi.fn(), hasPermission: permission => deny !== permission,
  };
  const wrap = (id: string) => <QueryClientProvider client={client}>
    <AuthContext.Provider value={{ ...auth, user: { ...auth.user!, id } }}><MemoryRouter>{element}</MemoryRouter></AuthContext.Provider>
  </QueryClientProvider>;
  const rendered = render(wrap('reader'));
  return (id: string) => rendered.rerender(wrap(id));
}
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); vi.resetAllMocks(); });
const switchReport = () => fireEvent.click(screen.getByRole('button', { name: label }));
const sort = (value: string) => fireEvent.change(screen.getByLabelText('商品排序'), { target: { value } });
const refresh = () => fireEvent.click(screen.getByRole('button', { name: '更新核對' }));

describe('posted margin reader', () => {
  it.each([
    { page: <MarginAnalysisPage />, selected: 'margin' },
    { page: <SalesRankingPage />, selected: 'revenue' },
  ])('keeps one active basis and the selected month, with $selected first', async ({ page, selected }) => {
    get.mockImplementation(async (path, { params }) => {
      if (path !== route) return pending;
      const wire = response(params);
      wire.data.items[0].saleCost = '9007199254740993.0001';
      return { data: wire };
    });
    setup(page);
    switchReport();
    await screen.findByText('合成商品');
    expect(screen.getByLabelText('商品排序')).toHaveValue(selected);
    expect(screen.getByText('9,007,199,254,740,993.0001')).toBeVisible();
    expect(screen.getByText('60%')).toBeVisible();
    expect(screen.getByRole('link', { name: '查看 合成商品 目前庫存' }))
      .toHaveAttribute('href','/inventory?view=workbench&q=SKU-1&item=id');
    expect(screen.queryByRole('note')).toBeNull();
    fireEvent.change(screen.getByLabelText('核對月份'), { target: { value: '2024-02' } });
    await screen.findByText('合成商品');
    sort('inactive');
    await screen.findByText('合成商品');
    const [path, { params, signal }] = get.mock.calls[get.mock.calls.length - 1]!;
    expect(path).toBe(route);
    expect(params).toEqual({ period: '2024-02', sort: 'inactive', page: 1, limit: 25 });
    expect(signal).toBeInstanceOf(AbortSignal);
    fireEvent.click(screen.getByRole('button', { name: '返回目前成本估算' }));
    expect(screen.getByRole('note')).toHaveTextContent('目前成本估算');
    expect(screen.queryByText('合成商品')).toBeNull();
    expect(get.mock.calls[get.mock.calls.length - 1]?.[0]).toContain('2024-02');
  });

  it.each(['read:reports', 'read:products', 'read:shifts'])('requires %s to offer the additional read', grant => {
    get.mockImplementation(() => pending);
    setup(<MarginAnalysisPage />,grant);
    expect(screen.queryByRole('button', { name: label })).toBeNull();
    expect(get.mock.calls.map(([path]) => path)).not.toContain(route);
  });

  it('preserves known zeroes, flags stock drift and never displays a missing subtotal as zero', async () => {
    get.mockImplementation(async (path, { params }) => {
      if (path !== route) return pending;
      const { data } = response(params);
      return { data: { success: true, data: { ...data,
        summary: { ...data.summary, stockMismatches: 1, capital: null, margin: null, missingProducts: 1 },
        items: [{ ...data.items[0], stockMismatch: true, capital: null, margin: null, marginPct: null }] } } };
    });
    setup(<MarginAnalysisPage />);
    switchReport();
    expect(await screen.findByRole('alert')).toHaveTextContent('1 項庫存數量與流水不符');
    expect(screen.getByText('庫存不符')).toBeVisible();
    expect(screen.getAllByText('待核對')).toHaveLength(4);
    expect(screen.getAllByText('0').length).toBeGreaterThan(1);
  });

  it('explains a matched day with unpaid issues without requesting or linking to orders', async () => {
    get.mockImplementation(async (path, { params }) => {
      if (path !== route) return pending;
      const { data } = response(params);
      return { data: { success: true, data: { ...data,
        summary: { ...data.summary, pendingUnpaidOrders: 2, sales: null, revenue: null, margin: null,
          reconciled: false, missingProducts: 1 },
        items: [{ ...data.items[0], sales: null, quantity: null, revenue: null, margin: null, marginPct: null }] } } };
    });
    setup(<MarginAnalysisPage />,'read:orders');
    switchReport();
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent('2 筆待處理訂單已出庫，尚無收款紀錄');
    expect(notice).toHaveTextContent('即使日結相符，毛利仍待核對');
    expect(notice).toHaveTextContent('到「訂單」篩選 Pending');
    expect(notice).not.toHaveTextContent('收付款待核對');
    expect(screen.getByText(/日結相符 1 天/)).toBeVisible();
    expect(screen.getByText('毛利試算').parentElement).toHaveTextContent('待核對');
    expect(document.querySelector('a[href*="/orders"]')).toBeNull();
    expect(get.mock.calls.some(([path]) => path.includes('/orders'))).toBe(false);
  });

  it.each([401,403])('hides current and cached sorts on %s and requires a fresh allowed read', async status => {
    get.mockImplementation(async (path, { params }) => path === route ? { data: response(params) } : pending);
    const changeReader = setup(<MarginAnalysisPage />);
    switchReport();
    await screen.findByText('合成商品');
    sort('revenue');
    await screen.findByText('合成商品');
    get.mockRejectedValueOnce({ response: { status } });
    refresh();
    expect(await screen.findByText(/存取被拒絕/)).toBeVisible();
    expect(screen.queryByText('合成商品')).toBeNull();
    get.mockImplementationOnce(() => pending);
    sort('margin');
    expect(screen.queryByText('合成商品')).toBeNull();
    changeReader('someone-else');
    expect(screen.queryByText('合成商品')).toBeNull();
    expect(screen.queryByText('已過帳毛利與庫存')).toBeNull();
    switchReport();
    await screen.findByText('合成商品');
  });

  it('warns about stale data on a temporary failure and offers explicit refresh', async () => {
    get.mockImplementation(async (path, { params }) => path === route ? { data: response(params) } : pending);
    setup(<MarginAnalysisPage />);
    switchReport();
    await screen.findByText('合成商品');
    get.mockRejectedValueOnce(new Error('temporary failure'));
    refresh();
    expect(await screen.findByRole('alert')).toHaveTextContent('可能已過期');
    expect(screen.getByText('合成商品')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '重試已過帳毛利' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('distinguishes a real empty month from a source failure', async () => {
    get.mockImplementation(async (path, { params }) => {
      if (path !== route) return pending;
      return { data: { success: true, data: { ...response(params).data, items: [], total: 0 } } };
    });
    setup(<SalesRankingPage />);
    switchReport();
    expect(await screen.findByText(/此期間沒有可列出的銷售/)).toBeVisible();
    expect(screen.queryByText('毛利試算')).toBeNull();
  });
});

describe('posted wire contract', () => {
  const params: Params = { period: '2024-02', sort: 'margin', page: 1, limit: 25 };
  const { data } = response(params);
  it.each([
    { ...data, period: '2024-01' }, { ...data, sort: 'capital' }, { ...data, total: 3 },
    { ...data, total: 2, items: [...data.items, ...data.items] },
    { ...data, summary: { ...data.summary, margin: 0.1 } },
    { ...data, summary: { ...data.summary, margin: '0.00001' } },
    { ...data, summary: { ...data.summary, capital: 'NaN' } },
    { ...data, summary: { ...data.summary, pendingUnpaidOrders: -1 } },
    { ...data, summary: { ...data.summary, pendingUnpaidOrders: 1.5 } },
    { ...data, items: [{ ...data.items[0], quantity: '-1' }] },
  ])('rejects a wrong page, duplicate product or lossy number %#', async malformed => {
    get.mockResolvedValueOnce({ data: { success: true, data: malformed } });
    await expect(getPostedMargin(params,new AbortController().signal)).rejects.toThrow(/已過帳毛利/);
  });
});
