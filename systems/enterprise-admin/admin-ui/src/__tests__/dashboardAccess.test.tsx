import '@testing-library/jest-dom/vitest';
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { advanceAuthGeneration, currentAuthGeneration } from '../api/authSession';
import { AuthContext, type AuthContextType } from '../hooks/authContext';
import { ToastContext } from '../components/toastContext';
import DashboardPage from '../pages/DashboardPage';

const api = vi.hoisted(() => ({
    getKPIs: vi.fn(), getCrmMetrics: vi.fn(), getAnalyticsKpis: vi.fn(), getAnalyticsTrends: vi.fn(),
    getBonusGate: vi.fn(), getHeatmap: vi.fn(), getReorderForecast: vi.fn(),
}));
vi.mock('../api/dashboard', () => ({ dashboardApi: api }));
vi.mock('../components/PlanGate', () => ({ default: ({ children }: { children: ReactNode }) => children }));
// Observe the disclosure outside the chart. No layout engine or network is involved.
vi.mock('recharts', () => {
    const node = () => null;
    return { ResponsiveContainer: node, AreaChart: node, Area: node, XAxis: node, YAxis: node,
        CartesianGrid: node, Tooltip: node, Legend: node };
});

const toast = { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() };
const plan = vi.hoisted(() => ({ tier: 'pro' }));
vi.mock('../hooks/usePlan', async load => ({
    ...await load<typeof import('../hooks/usePlan')>(),
    usePlan: () => ({ data: { plan: plan.tier }, isError: false }),
}));
const grants = ['read:dashboard', 'read:crm', 'read:analytics'];
const kpis = (name: string) => ({
    customers: { total: 1, newThisMonth: 1 },
    revenue: { totalLifetime: 350 },
    inventory: { totalProducts: 2, lowStockCount: 0, lowStockItems: [] },
    suppliers: { avgDeliveryReliability: null, avgDefectRate: null },
    interactionsReadable: true,
    recentInteractions: [{ id: 'activity', type: 'STORE_VISIT', content: name + ' note',
        interactedAt: '2026-12-01T01:02:03.000Z', customer: { name } }],
});
const metrics = {
    totalCustomers: 1, repeatCustomers: 0, repurchaseRate: 0,
    averageLTV: 350, totalRevenue: 350, churnRate90d: 0, atRiskCustomers: 0,
};
const bonus = {
    gatePass: true, grossMarginPass: true, grossMarginPct: 30, cccPass: true, cccDays: 22,
    estimatedBonusPool: 15, totalRevenue: 1000,
};
let client: QueryClient;
function view(id = 'reader', permissions = grants, open = true) {
    const auth: AuthContextType = {
        user: { id, email: 'qa@example.invalid', fullName: 'Synthetic reader', permissions, roles: [] },
        loading: false, login: vi.fn(), logout: vi.fn(), demoLogin: vi.fn(),
        hasPermission: permission => permissions.includes(permission),
    };
    return <AuthContext.Provider value={auth}><ToastContext.Provider value={toast}>
        <QueryClientProvider client={client}><MemoryRouter>{open && <DashboardPage />}</MemoryRouter></QueryClientProvider>
    </ToastContext.Provider></AuthContext.Provider>;
}
const refresh = () => fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
function expectHidden() {
    expect(screen.queryByText('First visitor')).not.toBeInTheDocument();
    expect(screen.queryByText('First visitor note')).not.toBeInTheDocument();
    expect(screen.queryByText('No Activity')).not.toBeInTheDocument();
}
beforeEach(() => {
    vi.resetAllMocks();
    plan.tier = 'pro';
    client = new QueryClient({ defaultOptions: { queries: { gcTime: 0, retry: false, staleTime: 30000 } } });
    api.getKPIs.mockResolvedValue(kpis('First visitor'));
    api.getCrmMetrics.mockResolvedValue(metrics);
    api.getAnalyticsKpis.mockResolvedValue({ gross_margin_pct: 30, ltv_twd: 105, cac_twd: 12, aov_twd: 100, ccc_days: 22 });
    api.getAnalyticsTrends.mockResolvedValue([{ period: '2028-02', gross_margin_pct: 30, aov_twd: 100 }]);
    api.getBonusGate.mockResolvedValue(bonus);
    api.getHeatmap.mockResolvedValue([]);
    api.getReorderForecast.mockResolvedValue([]);
});
afterEach(() => { cleanup(); client.clear(); vi.useRealTimers(); });

describe('Dashboard session and business estimates', () => {
    it.each(['kpis', 'crm'])('keeps the old activity hidden through %s denial, failure, cache replay and remount', async report => {
        const page = render(view());
        expect(await screen.findByText('First visitor')).toBeVisible();
        const read = report === 'kpis' ? api.getKPIs : api.getCrmMetrics;
        const key = ['dashboard', 'reader', currentAuthGeneration(), report];
        const matches = client.getQueryCache().findAll({ queryKey: key, exact: false, type: 'active' });
        expect(matches).toHaveLength(1);
        const [cached] = matches;
        expect(cached.queryKey).toEqual([...key, expect.objectContaining({
            readerScope: JSON.stringify(['reader', currentAuthGeneration(), grants]),
            canReadDashboard: true, canReadCrm: true,
        }), { readerId: 'reader' }]);
        const authorized = cached.state.data;
        expect(authorized).toEqual(report === 'kpis' ? kpis('First visitor') : metrics);
        read.mockRejectedValueOnce({ response: { status: 403 } }).mockRejectedValue({ response: { status: 503 } });
        refresh();
        expect(await screen.findByRole('alert')).toHaveTextContent('讀取失敗');
        expectHidden();
        refresh();
        await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
        await waitFor(() => expect(client.isFetching()).toBe(0));
        expectHidden();
        // Resetting Query's last error must not reset the authorization decision.
        act(() => { client.setQueryData(cached.queryKey, authorized); });
        expect(client.getQueryState(cached.queryKey)?.status).toBe('success');
        page.rerender(view());
        expect(screen.getByRole('alert')).toHaveTextContent('讀取失敗');
        expectHidden();
        page.rerender(view('reader', grants, false));
        page.rerender(view());
        expectHidden();
        await waitFor(() => expect(client.isFetching()).toBe(0));
        expect(await screen.findByRole('alert')).toHaveTextContent('讀取失敗');
        expectHidden();
        api.getKPIs.mockResolvedValue(kpis('Restored visitor'));
        api.getCrmMetrics.mockResolvedValue(metrics);
        refresh();
        expect(await screen.findByText('Restored visitor note')).toBeVisible();
        expectHidden();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it.each(['actor', 'generation', 'grant'])('ignores a previous interaction response after a change of %s', async change => {
        const page = render(view());
        await screen.findByText('First visitor');
        let resolve!: (value: ReturnType<typeof kpis>) => void;
        api.getKPIs.mockReturnValueOnce(new Promise<ReturnType<typeof kpis>>(done => { resolve = done; }));
        refresh();
        await waitFor(() => expect(api.getKPIs).toHaveBeenCalledTimes(2));
        api.getKPIs.mockResolvedValue(kpis('Current visitor'));
        if (change === 'generation') act(() => { advanceAuthGeneration(); });
        else page.rerender(change === 'grant' ? view('reader', ['read:dashboard']) : view('next'));
        expectHidden();
        if (change === 'grant') {
            expect(await screen.findByText(/沒有顧客互動紀錄的檢視權限/)).toBeVisible();
            expect(api.getKPIs).toHaveBeenLastCalledWith(false);
        } else expect(await screen.findByText('Current visitor')).toBeVisible();
        await act(async () => { resolve(kpis('Late visitor')); });
        expect(screen.queryByText(/Late visitor/)).not.toBeInTheDocument();
        expectHidden();
        if (change === 'grant') expect(screen.queryByText(/Current visitor/)).not.toBeInTheDocument();
        else expect(screen.getByText('Current visitor')).toBeVisible();
        page.rerender(view('other', []));
        expect(screen.queryByText(/visitor/)).not.toBeInTheDocument();
        expect(api.getKPIs).toHaveBeenCalledTimes(3);
    });

    it('passes the Taipei month to monthly reads and explains estimate assumptions on both sides of midnight', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2028-02-29T15:59:59.999Z'));
        render(view());
        expect(await screen.findByText('已達試算門檻')).toBeVisible();
        expect(screen.getByText(/預估獎金池 15 元/)).toBeVisible();
        expect(screen.getByText(/達標不代表獎金已核准或發放/)).toBeVisible();
        expect(screen.getByText(/CCC.*預設 22 天/)).toBeVisible();
        expect(screen.getByText(/3\.5 × 毛利率/)).toBeVisible();
        expect(screen.getByText(/進價異動會改變歷史試算值/)).toBeVisible();
        expect(screen.getByText('每位顧客平均累計消費')).toBeVisible();
        expect(document.body).not.toHaveTextContent(/PASS|FAIL/);
        const monthly = [api.getAnalyticsKpis, api.getAnalyticsTrends, api.getBonusGate, api.getHeatmap];
        for (const read of monthly) expect(read.mock.calls).toEqual([['2028-02']]);
        vi.setSystemTime(new Date('2028-02-29T16:00:00.000Z'));
        api.getBonusGate.mockResolvedValue({ ...bonus, cccDays: 31, cccPass: false, gatePass: false, estimatedBonusPool: 0 });
        refresh();
        expect(await screen.findByText('未達試算門檻')).toBeVisible();
        expect(screen.getByText('31 天')).toBeVisible();
        expect(screen.queryByText(/預估獎金池/)).not.toBeInTheDocument();
        expect(screen.getByText(/營運試算月份 2028-03/)).toBeVisible();
        for (const read of monthly) expect(read.mock.calls).toEqual([['2028-02'], ['2028-03']]);
    });

    it('does not render a missing analytics order value as zero for a CRM-only reader', async () => {
        render(view('reader', ['read:crm']));
        expect(await screen.findByText('每位顧客平均累計消費')).toBeVisible();
        expect(screen.queryByText(/Average Order Value/)).not.toBeInTheDocument();
        expect(screen.queryByText(/獎金門檻/)).not.toBeInTheDocument();
        expect(api.getCrmMetrics).toHaveBeenCalledTimes(1);
        for (const [name, read] of Object.entries(api)) if (name !== 'getCrmMetrics') expect(read).not.toHaveBeenCalled();
    });
});

it('does not query pro reports or display master inventory for a starter account', async () => {
    plan.tier = 'starter';
    render(view('starter', [...grants, 'read:products']));
    await screen.findByText('First visitor');
    expect(api.getAnalyticsKpis).toHaveBeenCalledTimes(1);
    expect(api.getAnalyticsTrends).toHaveBeenCalledTimes(1);
    expect(api.getBonusGate).not.toHaveBeenCalled();
    expect(api.getHeatmap).not.toHaveBeenCalled();
    expect(api.getReorderForecast).not.toHaveBeenCalled();
    expect(screen.queryByText(/未扣除保留/)).toBeNull();
});

it('drops forecast data immediately when a pro reader loses product access', async () => {
    const tree = render(view('same', [...grants, 'read:products']));
    await screen.findByText(/主檔數量未扣除保留/);
    expect(api.getReorderForecast).toHaveBeenCalledTimes(1);
    tree.rerender(view('same', grants));
    expect(screen.queryByText(/主檔數量未扣除保留/)).toBeNull();
    await screen.findByText('First visitor');
    expect(api.getReorderForecast).toHaveBeenCalledTimes(1);
});
