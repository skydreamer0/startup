import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { advanceAuthGeneration } from '../api/authSession';
import { getPostedMargin } from '../api/postedMargin';
import { AuthContext, type AuthContextType } from '../hooks/authContext';
import MarginAnalysisPage from '../pages/Reports/MarginAnalysisPage';
import SalesRankingPage from '../pages/Reports/SalesRankingPage';

type Params = Parameters<typeof getPostedMargin>[0];
type Request = { params: Params; signal: AbortSignal; responseType?: 'blob'; headers?: Record<string,string> };
type Wire = { status: number; data: unknown; headers?: Record<string,string> };
const { get, save } = vi.hoisted(() => ({
  get: vi.fn<(path: string, options: Request) => Promise<Wire>>(), save: vi.fn(),
}));
vi.mock('../api/requestLifecycle', () => ({ saveBlob: save }));
vi.mock('../api/client', () => ({ default: { get } }));
const route = '/reports/posted-margin';
const metrics = {
  sales: '20', refunded: '0', revenue: '20', saleCost: '8', returnCost: '0', cogs: '8', margin: '12',
  openingCapital: '40', capital: '32', turnover: '0.2222', inactiveCapital: '0',
};
function response(params: Params) {
  return { success: true, data: {
    ...params, basis: 'POSTED_V1', store: { code: '0001', name: '合成門店' }, pageFingerprint: 'a'.repeat(64),
    days: [{ businessDate: params.period + '-01', paid: '20', paidBack: '0', netCash: '20', unresolvedOrders: 0, closeStatus: 'MATCHED' }],
    observedAt: '2026-03-02T00:00:00.000Z', complete: true, total: 1,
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
      return { status: 200, data: wire };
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
    // Generated clients send the selected month as an Axios query parameter,
    // never as an interpolated path. Assert the exact path and parameters.
    const [estimatePath, estimateOptions] = get.mock.calls[get.mock.calls.length - 1]!;
    expect(estimatePath).toBe(selected === 'margin' ? '/reports/margin/trend' : '/reports/sales-ranking');
    expect(estimateOptions.params).toEqual(selected === 'margin'
      ? { to: '2024-02' }
      : { period: '2024-02', sort: 'revenue', limit: '20' });
    expect(estimateOptions.signal).toBeInstanceOf(AbortSignal);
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
      return { status: 200, data: { success: true, data: { ...data,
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

  it('keeps proven turnover and capital, withholding inactivity after unassigned tender', async () => {
    get.mockImplementation(async (path, { params }) => {
      if (path !== route) return pending;
      const { data } = response(params);
      return { status: 200, data: { success: true, data: { ...data, total: 2,
        summary: { ...data.summary, paid: '33.0001', netCash: '33.0001', sales: null, revenue: null,
          saleCost: null, cogs: null, margin: null, openingCapital: '90', capital: '82',
          turnover: null, inactiveCapital: null, reconciled: false },
        days: [{ ...data.days[0], paid: '33.0001', netCash: '33.0001' }],
        items: [{ ...data.items[0], name: 'TURN', sku: 'TURN' },
          { ...data.items[0], id: 'idle', name: 'IDLE', sku: 'IDLE', quantity: '0', sales: '0',
            revenue: '0', saleCost: '0', cogs: '0', margin: '0', marginPct: null, openingCapital: '50',
            capital: '50', turnover: '0', inactiveCapital: null }] } } };
    });
    setup(<MarginAnalysisPage />);
    switchReport();
    const turn = within(await screen.findByRole('row', { name: /TURN/ })).getAllByRole('cell');
    const idle = within(screen.getByRole('row', { name: /IDLE/ })).getAllByRole('cell');
    expect(screen.getByText(/收款 33.0001/)).toBeVisible();
    expect(screen.getByText(/整月未售資金 待核對/)).toBeVisible();
    expect(turn.slice(-3).map(el => el.textContent)).toEqual(['32','0.2222','0']);
    expect(idle.slice(-3).map(el => el.textContent)).toEqual(['50','0','待核對']);
  });

  it('explains a matched day with unpaid issues without requesting or linking to orders', async () => {
    get.mockImplementation(async (path, { params }) => {
      if (path !== route) return pending;
      const { data } = response(params);
      return { status: 200, data: { success: true, data: { ...data,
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
    get.mockImplementation(async (path, { params }) => path === route ? { status: 200, data: response(params) } : pending);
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
    get.mockImplementation(async (path, { params }) => path === route ? { status: 200, data: response(params) } : pending);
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
      const { data } = response(params);
      return { status: 200, data: { success: true, data: { ...data, days: [], items: [], total: 0,
        summary: { ...data.summary, paid: '0', netCash: '0', matchedDays: 0 } } } };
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
  it('accepts POSTED_V1 without extra markers and strips unrelated fields', async () => {
    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: { ...data,
      events: ['internal'], items: [{ ...data.items[0], costEvidence: 'internal' }] } } });
    await expect(getPostedMargin(params,new AbortController().signal)).resolves.toEqual(data);
  });
  it.each([
    { success: true, error: { code: 'BAD_REQUEST' }, data },
    { success: true, data: { ...data, error: { code: 'BAD_REQUEST' } } },
    { success: true, version: 1, data }, { success: true, schemaVersion: 2, data },
    { success: true, resultVersion: 3, data }, { success: true, payloadVersion: '1', data },
    { success: true, version: 1, data: { ...data, schemaVersion: 2 } },
    ...[{ basis: 'POSTED_V2' }, { version: 99 }, { resultVersion: '1' }, { schemaVersion: null },
      { payloadVersion: 2 }, { store: { ...data.store, version: 1 } },
      { summary: { ...data.summary, schemaVersion: 1 } }, { days: [{ ...data.days[0], resultVersion: 3 }] },
      { items: [{ ...data.items[0], version: 1, payloadVersion: 2 }] }]
      .map(delta => ({ success: true, data: { ...data, ...delta } })),
  ])('rejects conflicting or unnegotiated wire markers before projection %#', async wire => {
    get.mockResolvedValueOnce({ status: 200, data: wire });
    await expect(getPostedMargin(params,new AbortController().signal)).rejects.toThrow(/已過帳毛利/);
  });
  it.each([
    { ...data, pageFingerprint: 'bad' }, { ...data, store: { name: '缺代號' } },
    { ...data, days: [] }, { ...data, days: [data.days[0], data.days[0]] },
    ...[{ businessDate: '2024-03-01' }, { businessDate: '2024-02-30' }, { paid: '20.0001' }, { paidBack: '0.0001' },
      { netCash: '19.9999' }, { unresolvedOrders: 1 }, { closeStatus: 'CHANGED' }]
      .map(delta => ({ ...data, days: [{ ...data.days[0], ...delta }] })),
    { ...data, period: '2024-01' }, { ...data, sort: 'capital' }, { ...data, total: 3 },
    { ...data, total: 2, items: [...data.items, ...data.items] },
    { ...data, summary: { ...data.summary, margin: 0.1 } },
    { ...data, summary: { ...data.summary, margin: '0.00001' } },
    { ...data, summary: { ...data.summary, capital: 'NaN' } },
    { ...data, summary: { ...data.summary, pendingUnpaidOrders: -1 } },
    { ...data, summary: { ...data.summary, pendingUnpaidOrders: 1.5 } },
    { ...data, items: [{ ...data.items[0], quantity: '-1' }] },
  ])('rejects a wrong page, duplicate product or lossy number %#', async malformed => {
    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: malformed } });
    await expect(getPostedMargin(params,new AbortController().signal)).rejects.toThrow(/已過帳毛利/);
  });
});

const workbook = () => screen.getByRole('button', { name: '匯出本頁 Excel' });
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const binary = () => ({
  status: 200, headers: { 'x-posted-page': 'a'.repeat(64) }, data: new Blob(['stored report'], { type: mime }),
});

async function readyToExport() {
  get.mockImplementation(async (path, { params }) => path === route ? { status: 200, data: response(params) } : pending);
  const changeReader = setup(<MarginAnalysisPage />);
  switchReport();
  await screen.findByText('合成商品');
  return changeReader;
}

describe('authorized, page-bound workbook', () => {
  it('cannot export when an explicit future schema or incomplete older response is rejected', async () => {
    let future = true;
    get.mockImplementation(async (path, { params }) => {
      if (path !== route) return pending;
      const { data } = response(params);
      return { status: 200, data: { success: true, data: future
        ? { ...data, schemaVersion: 99 }
        : { ...data, days: undefined, store: undefined, pageFingerprint: undefined } } };
    });
    setup(<SalesRankingPage />);
    switchReport();
    expect(await screen.findByRole('alert')).toHaveTextContent('讀取失敗');
    expect(screen.queryByRole('button', { name: '匯出本頁 Excel' })).toBeNull();
    future = false;
    refresh();
    await waitFor(() => expect(get.mock.calls.filter(([path]) => path === route)).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole('button', { name: '更新核對' })).toHaveAttribute('aria-busy','false'));
    expect(screen.getByRole('alert')).toHaveTextContent('讀取失敗');
    expect(screen.queryByText('合成商品')).toBeNull();
    expect(screen.queryByRole('button', { name: '匯出本頁 Excel' })).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it('shows the real ledger when a historical payment has no corresponding product rows', async () => {
    get.mockImplementation(async (path, { params }) => {
      if (path !== route) return pending;
      const { data } = response(params);
      return { status: 200, data: { success: true, data: { ...data, items: [], total: 0,
        summary: { ...data.summary, sales: null, revenue: null, cogs: null, saleCost: null,
          margin: null, reconciled: false, matchedDays: 0, changedDays: 1 },
        days: [{ ...data.days[0], closeStatus: 'CHANGED' }] } } };
    });
    setup(<SalesRankingPage />);
    switchReport();
    await screen.findByText(/沒有可列出的商品明細/);
    expect(screen.getByText(/收款 20 · 本機登記退款 0 · 現金淨額 20/)).toBeVisible();
    expect(screen.getByText('收款與退款只加總本機已知分錄。實際退現與外部清算請另行核對。')).toBeVisible();
    fireEvent.click(screen.getByText(/查看逐日核對/));
    expect(screen.getByRole('region', { name: /逐日收付款/ })).toHaveTextContent('關帳後有差異');
    expect(screen.queryByRole('button', { name: '匯出本頁 Excel' })).toBeNull();
  });

  it('sends precisely the selected Taipei period, sort and page, marking the summary scope', async () => {
    get.mockImplementation(async (path, { params, responseType }) => {
      if (path !== route) return pending;
      if (responseType === 'blob') return binary();
      const payload = response(params);
      payload.data.total = 26;
      if (params.page === 1) payload.data.items = Array.from({ length: 25 }, (_, n) => ({
        ...payload.data.items[0], id: 'id-' + n, sku: 'SKU-' + n, name: '第一頁-' + n,
      }));
      return { status: 200, data: payload };
    });
    setup(<SalesRankingPage />);
    switchReport();
    await screen.findByText('第一頁-0');
    fireEvent.change(screen.getByLabelText('核對月份'), { target: { value: '2024-02' } });
    await screen.findByText('第一頁-0');
    sort('capital');
    await screen.findByText('第一頁-0');
    fireEvent.click(screen.getByRole('button', { name: '下一頁' }));
    await screen.findByText('合成商品');
    expect(screen.getByText(/合成門店（0001）/)).toBeVisible();
    expect(screen.getByText(/第 2 頁，僅含第 26 至 26 項商品/)).toHaveTextContent('全店合計');
    fireEvent.click(workbook());
    expect(await screen.findByText(/已送出下載要求/)).toBeVisible();
    expect(get).toHaveBeenLastCalledWith(route, {
      params: { period: '2024-02', sort: 'capital', page: 2, limit: 25 },
      headers: { Accept: mime, 'X-Posted-Page': 'a'.repeat(64) }, responseType: 'blob', signal: expect.any(AbortSignal),
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(expect.any(Blob), 'posted-margin-2024-02-capital-p2.xlsx');
  });

  it.each([401, 403])('discards cached costs after a live %s on export and requires a fresh read', async status => {
    await readyToExport();
    sort('quantity');
    await screen.findByText('合成商品');
    get.mockRejectedValueOnce({ response: { status } });
    workbook().focus();
    fireEvent.click(workbook());
    await screen.findByText(/存取被拒絕/);
    expect(screen.getByRole('button', { name: '更新核對' })).toHaveFocus();
    expect(screen.queryByText('合成商品')).toBeNull();
    expect(save).not.toHaveBeenCalled();
    sort('margin');
    expect(screen.queryByText('合成商品')).toBeNull();
    const requests = get.mock.calls.length;
    refresh();
    await screen.findByText('合成商品');
    expect(get.mock.calls.length).toBe(requests + 1);
  });

  it('does not download a changed page or retry without user review', async () => {
    await readyToExport();
    get.mockRejectedValueOnce({ response: { status: 409 } });
    fireEvent.click(workbook());
    expect(await screen.findByText(/報表已變動，未匯出/)).toBeVisible();
    const calls = get.mock.calls.length;
    fireEvent.click(workbook());
    expect(get.mock.calls).toHaveLength(calls);
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    { ...binary(), status: 206 },
    { ...binary(), headers: { 'x-posted-page': 'b'.repeat(64) } },
    { ...binary(), data: new Blob([], { type: mime }) },
    { ...binary(), data: new Blob(['{}'], { type: 'application/json' }) },
    { ...binary(), data: 'not a workbook' },
  ])('refuses a mismatched or malformed download %#', async reply => {
    await readyToExport();
    get.mockResolvedValueOnce(reply);
    fireEvent.click(workbook());
    await screen.findByText(/無法匯出本頁/);
    expect(save).not.toHaveBeenCalled();
  });

  it.each(['reader','session','period','sort','refresh','mode'])('cancels a delayed response on %s change and deduplicates clicks', async change => {
    const changeReader = await readyToExport();
    let resolve!: (value: Wire) => void;
    get.mockReturnValueOnce(new Promise<Wire>(accept => { resolve = accept; }));
    const calls = get.mock.calls.length;
    fireEvent.click(workbook());
    fireEvent.click(workbook());
    expect(get.mock.calls).toHaveLength(calls + 1);
    const signal = get.mock.calls[calls][1].signal;
    if (change === 'reader') changeReader('other');
    if (change === 'session') act(() => { advanceAuthGeneration(); });
    if (change === 'period') fireEvent.change(screen.getByLabelText('核對月份'), { target: { value: '2024-02' } });
    if (change === 'sort') sort('inactive');
    if (change === 'refresh') { get.mockReturnValueOnce(pending); refresh(); }
    if (change === 'mode') fireEvent.click(screen.getByRole('button', { name: '返回目前成本估算' }));
    await waitFor(() => expect(signal.aborted).toBe(true));
    await act(async () => { resolve(binary()); });
    expect(save).not.toHaveBeenCalled();
  });
});
