import '@testing-library/jest-dom/vitest';
import { currentTaipeiReportMonth } from '../pages/Reports/report-month';
import { useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextType } from '../hooks/authContext';
import CashFlowPage from '../pages/Reports/CashFlowPage';
import MarginAnalysisPage from '../pages/Reports/MarginAnalysisPage';
import SalesRankingPage from '../pages/Reports/SalesRankingPage';
import InventoryAnalyticsPage from '../pages/Inventory/InventoryAnalyticsPage';
import SupplierListPage from '../pages/Inventory/SupplierListPage';
const { get, write } = vi.hoisted(() => ({ get: vi.fn(), write: vi.fn() }));
vi.mock('../api/client', () => ({ default: { get, post: write, put: write, delete: write } }));
vi.mock('recharts', () => {
    const Chart = ({ data, children }: { data?: unknown; children?: ReactNode }) => <div>{data ? <pre>{JSON.stringify(data)}</pre> : null}{children}</div>;
    return { BarChart: Chart, Bar: Chart, XAxis: Chart, YAxis: Chart, CartesianGrid: Chart, Tooltip: Chart, Legend: Chart, ResponsiveContainer: Chart, LineChart: Chart, Line: Chart, PieChart: Chart, Pie: Chart, Cell: Chart };
});
const subjects = [
    { slug: 'cashflow', label: '現金流報表', Component: CashFlowPage, data: { period: currentTaipeiReportMonth(), beginningCash: 300000, operatingInflows: 1543, financingCashFlow: 0, netCashFlow: 1543, operatingOutflows: 0, investingOutflows: 0, endingCash: 301543, expensesBreakdown: [] } },
    { slug: 'margin', label: '毛利報表', Component: MarginAnalysisPage, data: { period: currentTaipeiReportMonth(), summary: { totalRevenue: 1543, totalCogs: 1, totalMargin: 1542, totalMarginPct: 99 }, products: [] } },
    { slug: 'sales-ranking', label: '銷售排行', Component: SalesRankingPage, data: { period: currentTaipeiReportMonth(), topProducts: [{ margin: 1542, id: 'a', name: 'PRIVATE_READER_A', sku: 'A', quantity: 1, revenue: 1543, marginPct: 99, categoryName: 'Synthetic' }], categories: [] } },
];
let client: QueryClient, status: number, trendStatus: number;
let active: typeof subjects[number];
let pending = false;
let reader = 'reader-a';
const currentData = () => ({ status: 200, data: { success: true, data: active.data } });
// A unique numeric marker in a real chart field makes stale data observable
// without inventing a value for the requested reporting month.
const currentTrend = () => ({ status: 200, data: { success: true, data: [
    active.slug === 'cashflow'
        ? { ...active.data, operatingInflows: 72645198 }
        : { period: currentTaipeiReportMonth(), revenue: 72645198, margin: 1542, marginPct: 99 },
] } });
function Harness() {
    const [readerId, setReader] = useState('reader-a'); const [shown, setShown] = useState(true);
    const auth: AuthContextType = { user: { id: readerId, email: 'synthetic@example.test', fullName: 'Reader', roles: [], permissions: ['read:reports'] }, loading: false, login: vi.fn(), demoLogin: vi.fn(), logout: vi.fn(), hasPermission: () => true };
    return <AuthContext.Provider value={auth}><button onClick={() => { reader = reader === 'reader-a' ? 'reader-b' : 'reader-a'; setReader(reader); }}>Change reader</button><button onClick={() => setShown(value => !value)}>Toggle report</button>{shown && <active.Component />}</AuthContext.Provider>;
}
function setup(subject: typeof subjects[number]) { active = subject; client = new QueryClient({ defaultOptions: { queries: { retry: false } } }); render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>); }
beforeEach(() => { vi.clearAllMocks(); status = 200; trendStatus = 200; pending = false; reader = 'reader-a';
    get.mockImplementation(async (url: string) => {
        if (pending) return new Promise(() => {});
        const trend = url.endsWith('/trend'); const code = trend ? trendStatus : status;
        if (code !== 200) throw { response: { status: code } };
        return trend ? currentTrend() : currentData();
    });
});
afterEach(() => { expect(write).not.toHaveBeenCalled(); cleanup(); client?.clear(); });

describe('actual QueryClient report authorization recovery', () => {
    for (const subject of subjects) {
        for (const isTrend of subject.slug === 'sales-ranking' ? [false] : [false, true]) {
            it(`${subject.slug}: first ${isTrend ? 'trend' : 'report'} error retry retains notice, focus and busy state`, async () => {
                let release!: () => void;
                const held = new Promise<void>(resolve => { release = resolve; });
                const originalGet = get.getMockImplementation()!;
                const target = (url: string) => isTrend ? url.endsWith('/trend') : !url.endsWith('/trend');
                let calls = 0;
                get.mockImplementation(async (url: string, options: unknown) => {
                    if (target(url)) {
                        calls++;
                        await held;
                        if (calls === 1) throw { response: { status: 500 } };
                    }
                    return originalGet(url, options);
                });
                setup(subject);
                await waitFor(() => expect(calls).toBe(1));
                expect(screen.queryByRole('button', { name: /重試/ })).not.toBeInTheDocument();
                await waitFor(() => expect(document.body.textContent).toContain(isTrend ? '趨勢載入中' : `Loading ${subject.slug === 'cashflow' ? 'cash flow data' : subject.slug === 'margin' ? 'margin data' : 'sales ranking'}`));
                release();
                const label = isTrend ? '趨勢' : subject.label;
                const retry = await screen.findByRole('button', { name: `重試${label}` });
                const notice = screen.getByRole('region', { name: `${label}讀取狀態` });
                let finish!: () => void;
                const retryHeld = new Promise<void>(resolve => { finish = resolve; });
                get.mockImplementation(async (url: string, options: unknown) => {
                    if (target(url)) { calls++; await retryHeld; }
                    return originalGet(url, options);
                });
                retry.focus();
                fireEvent.keyDown(retry, { key: 'Enter' });
                fireEvent.click(retry);
                await waitFor(() => expect(retry).toHaveAttribute('aria-busy', 'true'));
                expect(screen.getByRole('region', { name: `${label}讀取狀態` })).toBe(notice);
                expect(screen.getByRole('button', { name: `重試${label}` })).toBe(retry);
                expect(retry).toHaveFocus();
                expect(retry).toHaveAttribute('aria-disabled', 'true');
                expect(within(notice).getByRole('status')).toHaveTextContent('重試中…');
                if (isTrend) expect(screen.queryByText('趨勢載入中…')).not.toBeInTheDocument();
                for (let i = 0; i < 2; i++) {
                    fireEvent.keyDown(retry, { key: 'Enter' });
                    fireEvent.click(retry);
                }
                expect(calls).toBe(2);
                finish();
                await waitFor(() => expect(screen.queryByRole('button', { name: `重試${label}` })).not.toBeInTheDocument());
                expect(document.body.textContent).toContain(isTrend ? '72645198' : '1,543');
            });
        }
    }
    for (const subject of subjects) {
        it(`${subject.slug}: denied cached data stays hidden after 500 and remount until authorized success`, async () => {
            setup(subject); await waitFor(() => expect(document.body.textContent).toContain('1,543'));
            status = 403; await act(async () => { await client.invalidateQueries({ queryKey: ['reports', subject.slug] }); });
            const retry = await screen.findByRole('button', { name: `重試${subject.label}` });
            expect(document.body.textContent).not.toContain('1,543');
            status = 500; fireEvent.click(retry);
            await waitFor(() => expect(client.getQueryCache().getAll().find(query => query.queryKey[1] === subject.slug)?.state.error).toMatchObject({ response: { status: 500 } }));
            expect(document.body.textContent).not.toContain('1,543');
            // A remount revalidates automatically; hold that read while retry is busy.
            const originalGet = get.getMockImplementation()!;
            const isMainReport = (url: string) => url === '/reports/' + subject.slug;
            let releaseRead!: () => void;
            const heldRead = new Promise<void>((resolve) => { releaseRead = resolve; });
            get.mockImplementation(async (url: string, options: unknown) => {
                if (isMainReport(url)) await heldRead;
                return originalGet(url, options);
            });
            fireEvent.click(screen.getByRole('button', { name: 'Toggle report' }));
            fireEvent.click(screen.getByRole('button', { name: 'Toggle report' }));
            const remountedRetry = await screen.findByRole('button', { name: `重試${subject.label}` });
            await waitFor(() => expect(remountedRetry).toHaveAttribute('aria-disabled', 'true'));
            const activeCalls = get.mock.calls.filter(([url]) => isMainReport(url)).length;
            fireEvent.click(remountedRetry);
            expect(get.mock.calls.filter(([url]) => isMainReport(url))).toHaveLength(activeCalls);
            expect(document.body.textContent).not.toContain('1,543');

            releaseRead();
            await waitFor(() => {
                expect(client.isFetching({ queryKey: ['reports', subject.slug] })).toBe(0);
                expect(remountedRetry).toHaveAttribute('aria-disabled', 'false');
            });
            expect(document.body.textContent).not.toContain('1,543');
            get.mockImplementation(originalGet);
            status = 200; fireEvent.click(remountedRetry);
            await waitFor(() => expect(document.body.textContent).toContain('1,543'));
        });
        it(`${subject.slug}: ordinary 500 retains authorized data with a stale notice`, async () => {
            setup(subject); await waitFor(() => expect(document.body.textContent).toContain('1,543'));
            status = 500; await act(async () => { await client.invalidateQueries({ queryKey: ['reports', subject.slug] }); });
            await screen.findByText(/可能已過期/); expect(document.body.textContent).toContain('1,543');
        });
        it(`${subject.slug}: actor change aborts pending old transport and late success cannot replace B or clear A denial`, async () => {
            setup(subject); await waitFor(() => expect(document.body.textContent).toContain('1,543'));
            status = 403; await act(async () => { await client.invalidateQueries({ queryKey: ['reports', subject.slug] }); });
            const retry = await screen.findByRole('button', { name: `重試${subject.label}` });
            const old = currentData(); const signals: AbortSignal[] = []; const releases: (() => void)[] = [];
            get.mockImplementation(async (url: string, options: { signal: AbortSignal }) => {
                if (reader === 'reader-a') return new Promise(resolve => { signals.push(options.signal); releases.push(() => resolve(old)); });
                if (url.endsWith('/trend')) return currentTrend();
                return { status: 200, data: { success: true, data: JSON.parse(JSON.stringify(active.data).replace(/1543/g, '2543')) } };
            });
            fireEvent.click(retry); await waitFor(() => expect(signals.length).toBeGreaterThan(0));
            fireEvent.click(screen.getByRole('button', { name: 'Change reader' }));
            await waitFor(() => expect(document.body.textContent).toContain('2,543'));
            expect(signals.every(signal => signal.aborted)).toBe(true);
            await act(async () => { releases.forEach(release => release()); });
            expect(document.body.textContent).not.toContain('1,543');
            get.mockImplementation(async () => { throw { response: { status: 500 } }; });
            fireEvent.click(screen.getByRole('button', { name: 'Change reader' }));
            await screen.findByRole('button', { name: `重試${subject.label}` });
            expect(document.body.textContent).not.toContain('1,543'); expect(document.body.textContent).not.toContain('2,543');
        });
        it(`${subject.slug}: changed reader cannot see a cached previous-reader report while new read is pending`, async () => {
            setup(subject); await waitFor(() => expect(document.body.textContent).toContain('1,543'));
            pending = true; fireEvent.click(screen.getByRole('button', { name: 'Change reader' }));
            await waitFor(() => expect(document.body.textContent).not.toContain('1,543'));
        });
    }
    for (const subject of subjects.slice(0, 2)) it(`${subject.slug}: trend denial does not reappear after failed retry`, async () => {
        setup(subject); await screen.findByText(/72645198/);
        trendStatus = 403; await act(async () => { await client.invalidateQueries({ queryKey: ['reports', `${subject.slug}-trend`] }); });
        await waitFor(() => expect(screen.queryByText(/72645198/)).not.toBeInTheDocument());
        trendStatus = 500; const retry = screen.getByRole('button', { name: '重試趨勢' }); fireEvent.click(retry);
        await waitFor(() => expect(client.getQueryCache().getAll().find(query => query.queryKey[1] === `${subject.slug}-trend`)?.state.error).toMatchObject({ response: { status: 500 } }));
        expect(screen.queryByText(/72645198/)).not.toBeInTheDocument();
    });
});

// Readiness used by the native initial-fault route must precede every API reply.
// Real components, useGuardedRead and QueryClient; only HTTP is controlled here.
describe('initial fault shell exists before data and survives errors', () => {
    for (const { slug, label, Component } of [...subjects,
        { slug: 'analytics', label: '商品分析', Component: InventoryAnalyticsPage },
        { slug: 'suppliers', label: '供應商清單', Component: SupplierListPage }]) {
        for (const status of [500, 403]) it(`${slug}: pending shell then ${status} is independent of held transport`, async () => {
            const rejects: ((reason: unknown) => void)[] = [];
            get.mockImplementation(() => new Promise((_resolve, reject) => { rejects.push(reject); }));
            client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
            const auth: AuthContextType = { user: { id: 'reader-a', email: 'synthetic@example.test', fullName: 'Reader', roles: [], permissions: ['read:reports', 'read:analytics', 'read:products', 'read:suppliers'] }, loading: false, login: vi.fn(), demoLogin: vi.fn(), logout: vi.fn(), hasPermission: () => true };
            const view = render(<AuthContext.Provider value={auth}><QueryClientProvider client={client}><Component /></QueryClientProvider></AuthContext.Provider>);
            await waitFor(() => expect(rejects.length).toBeGreaterThan(0));
            expect(client.isFetching()).toBeGreaterThan(0);
            expect(client.getQueryCache().getAll().every(query => query.state.data === undefined)).toBe(true);
            expect(view.container.querySelectorAll('.admin-reader-page')).toHaveLength(1);
            expect(view.container.querySelector('.admin-reader-page')).toBeVisible();
            await act(async () => { rejects.forEach(reject => reject({ response: { status } })); });
            await screen.findByRole('button', { name: `重試${label}` });
            expect(view.container.querySelectorAll('.admin-reader-page')).toHaveLength(1);
            expect(view.container.querySelector('.admin-reader-page')).toBeVisible();
        });
    }
});
