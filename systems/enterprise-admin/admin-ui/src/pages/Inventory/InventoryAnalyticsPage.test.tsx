import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextType } from '../../hooks/authContext';
import { currentTaipeiReportMonth } from '../Reports/report-month';
import Page from './InventoryAnalyticsPage';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock('../../api/client', () => ({ default: api }));
let host: HTMLDivElement;
let root: Root;
let client: QueryClient;
beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
});
afterEach(() => { act(() => root.unmount()); client.clear(); host.remove(); });
const allAccess = ['read:products', 'read:suppliers', 'read:analytics', 'read:reports'];
const auth = (id: string, permissions = allAccess): AuthContextType => ({ user: { id, email: 'synthetic@example.test', fullName: 'Synthetic', roles: [], permissions }, loading: false,
    login: async () => {}, logout: () => {}, demoLogin: () => {}, hasPermission: name => permissions.includes(name) });
function mount(id: string | null = 'reader-a', permissions = allAccess) { act(() => root.render(<AuthContext.Provider value={id ? auth(id, permissions) : { ...auth('unused'), user: null, loading: true }}><QueryClientProvider client={client}><Page /></QueryClientProvider></AuthContext.Provider>)); }
async function until(check: () => void) { await vi.waitFor(async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); check(); }); }
function button(name: string) { const found = [...host.querySelectorAll('button')].find(element => element.textContent?.trim() === name); expect(found).toBeDefined(); return found!; }
async function click(name: string) { await until(() => { expect(button(name).disabled).toBe(false); }); await act(async () => { button(name).click(); }); }
async function refresh(key: string[]) { await act(async () => { await client.refetchQueries({ queryKey: key }); }); }
const failure = (status: number) => ({ response: { status } });

const products = { summary: { star: 1, cash_cow: 0, hidden_gem: 0, underperformer: 0 }, medianRevenue: 9, medianMargin: 2,
    products: [{ id: 'p', name: 'SYNTHETIC_PRODUCT', sku: 'TEST', quadrant: 'star', totalQuantity: 1, totalRevenue: 9,
        marginPct: 2, categoryName: null, supplierName: null }] };
const suppliers = [{ id: 's', name: 'SYNTHETIC_RANKING', totalRevenue: 9, revenueShare: 100, avgMarginPct: 2, deliveryReliability: null,
    defectRate: null, compositeScore: 4, productCount: 1 }];
function envelope(data: unknown) { return { status: 200, data: { success: true, data } }; }
function success(url: string) { return Promise.resolve(envelope(url.includes('product-abc') ? products : suppliers)); }
describe('inventory analytics read state with real QueryClient', () => {
    it('keeps the estimate basis visible before data arrives and on both rankings', async () => {
        api.get.mockImplementation(success);
        mount();
        const note = () => host.querySelector('[role="note"][aria-label="目前成本估算，非歷史實際毛利"]');
        expect(note()?.textContent).toContain('調整進價會改變過往月份');
        expect(host.querySelector<HTMLInputElement>('[aria-label="台北營業月"]')?.value).toBe(currentTaipeiReportMonth());
        await until(() => expect(host.textContent).toContain('Margin %（估算）'));
        await click('🏢 Supplier Ranking');
        await until(() => expect(host.textContent).toContain('Avg Margin（估算）'));
        expect(note()?.textContent).toContain('未核對原付款、折扣分攤、退款或出庫成本');
    });

    it('rejects a future version and a missing supplier field without treating either as empty', async () => {
        api.get.mockImplementation(async (url: string) => url.includes('product-abc')
            ? envelope({ ...products, schemaVersion: 9 }) : envelope([{ ...suppliers[0], defectRate: undefined }]));
        mount();
        await until(() => expect(host.textContent).toContain('重試商品分析'));
        expect(host.textContent).not.toContain('SYNTHETIC_PRODUCT');
        await click('🏢 Supplier Ranking');
        await until(() => expect(host.textContent).toContain('重試供應商排行'));
        expect(host.textContent).not.toContain('SYNTHETIC_RANKING');
        expect(host.textContent).not.toContain('No supplier data found');
    });
    it('offers independently scoped retry after initial errors on both tabs', async () => {
        api.get.mockRejectedValue(failure(500)); mount();
        await until(() => expect(host.textContent).toContain('重試商品分析'));
        expect(host.textContent).not.toContain('Median Revenue');
        const before = api.get.mock.calls.filter(([url]) => url.includes('supplier-ranking')).length;
        api.get.mockImplementation(success); await click('重試商品分析');
        await until(() => expect(host.textContent).toContain('SYNTHETIC_PRODUCT'));
        expect(api.get.mock.calls.filter(([url]) => url.includes('supplier-ranking'))).toHaveLength(before);
        await click('🏢 Supplier Ranking'); expect(host.textContent).toContain('重試供應商排行');
        await click('重試供應商排行'); await until(() => expect(host.textContent).toContain('SYNTHETIC_RANKING'));
    });
    it('preserves ordinary failed-refetch data with stale warning and recovers', async () => {
        api.get.mockImplementation(success); mount(); await until(() => expect(host.textContent).toContain('SYNTHETIC_PRODUCT'));
        api.get.mockRejectedValue(failure(500)); await refresh(['analytics', 'product-abc']);
        await until(() => expect(host.textContent).toContain('可能已過期')); expect(host.textContent).toContain('SYNTHETIC_PRODUCT');
        api.get.mockImplementation(success); await click('重試商品分析'); await until(() => expect(host.querySelector('[role="alert"]')).toBeNull());
    });
    it.each([401,403])('hides cached product and supplier rows on %s then allows successful reload', async status => {
        api.get.mockImplementation(success); mount(); await until(() => expect(host.textContent).toContain('SYNTHETIC_PRODUCT'));
        api.get.mockRejectedValue(failure(status)); await refresh(['analytics']);
        await until(() => expect(host.textContent).toContain('存取被拒絕')); expect(host.textContent).not.toContain('SYNTHETIC_PRODUCT');
        await click('🏢 Supplier Ranking'); expect(host.textContent).not.toContain('SYNTHETIC_RANKING'); expect(host.textContent).toContain('存取被拒絕');
        api.get.mockImplementation(success); await click('重試供應商排行'); await until(() => expect(host.textContent).toContain('SYNTHETIC_RANKING'));
    });
    it('distinguishes successful empty from loading and keeps late replies in their query owner', async () => {
        let resolveProduct!: (value: unknown) => void;
        api.get.mockImplementation((url: string) => url.includes('product-abc') ? new Promise(resolve => { resolveProduct = resolve; }) : Promise.resolve(envelope([])));
        mount(); expect(host.textContent).not.toContain('No Data');
        await click('🏢 Supplier Ranking'); await until(() => expect(host.textContent).toContain('No supplier data found'));
        await act(async () => { resolveProduct(envelope(products)); });
        expect(host.textContent).not.toContain('SYNTHETIC_PRODUCT');
        await click('📦 ABC Product Analysis'); await until(() => expect(host.textContent).toContain('SYNTHETIC_PRODUCT'));
    });
    it('consumes real observer cancellation signals on unmount without publishing late data', async () => {
        const signals: AbortSignal[] = [];
        api.get.mockImplementation((_url: string, options: {signal: AbortSignal}) => { signals.push(options.signal); return new Promise(() => {}); });
        mount(); await until(() => expect(signals).toHaveLength(2)); act(() => root.render(null));
        expect(signals.every(signal => signal.aborted)).toBe(true);
        expect(client.getQueriesData({ queryKey: ['analytics', 'product-abc', currentTaipeiReportMonth()] })
            .every(([, data]) => data === undefined)).toBe(true);
    });
});

async function month(value: string) {
    const input = host.querySelector('input[type="month"]')!;
    await act(async()=>{ Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value')!.set!.call(input,value); input.dispatchEvent(new Event('input',{bubbles:true})); });
}
describe('analytics denial persists across owners', () => {
    it.each([401,403])('hides both tabs after denial then 500, remount and another month/reader success (%s)', async status => {
        client.setDefaultOptions({queries:{retry:false,gcTime:Infinity}});
        const originalMonth = currentTaipeiReportMonth();
        api.get.mockImplementation(success); mount(); await until(()=>expect(host.textContent).toContain('SYNTHETIC_PRODUCT'));
        api.get.mockRejectedValue(failure(status)); await refresh(['analytics']); await until(()=>expect(host.textContent).toContain('存取被拒絕'));
        api.get.mockRejectedValue(failure(500)); await refresh(['analytics']);
        const hiddenProduct=()=>{expect(host.textContent).not.toContain('SYNTHETIC_PRODUCT');expect(host.textContent).not.toContain('Median Revenue');expect(host.textContent).not.toContain('High Revenue, High Margin');};
        hiddenProduct(); await click('🏢 Supplier Ranking'); expect(host.textContent).not.toContain('SYNTHETIC_RANKING');
        // Successful supplier read is a different query and cannot unlock products.
        api.get.mockImplementation(success); await click('重試供應商排行'); await until(()=>expect(host.textContent).toContain('SYNTHETIC_RANKING'));
        await click('📦 ABC Product Analysis'); hiddenProduct();
        await month('2020-01'); await until(()=>expect(host.textContent).toContain('SYNTHETIC_PRODUCT'));
        api.get.mockRejectedValue(failure(500)); await month(originalMonth); await until(()=>{ expect(client.isFetching()).toBe(0); expect(host.textContent).toContain('存取被拒絕'); }); hiddenProduct();
        act(()=>root.render(null)); mount(); await until(()=>{ expect(client.isFetching()).toBe(0); expect(host.textContent).toContain('存取被拒絕'); }); hiddenProduct();
        api.get.mockImplementation(success); mount('reader-b'); await until(()=>expect(host.textContent).toContain('SYNTHETIC_PRODUCT'));
        api.get.mockRejectedValue(failure(500)); mount(); await until(()=>{ expect(client.isFetching()).toBe(0); expect(host.textContent).toContain('存取被拒絕'); }); hiddenProduct();
        api.get.mockImplementation(success); await click('重試商品分析'); await until(()=>expect(host.textContent).toContain('SYNTHETIC_PRODUCT'));
    });
});

it('wraps the analytics tab row instead of forcing whole-page horizontal scrolling', async () => {
    api.get.mockRejectedValue(failure(500)); mount();
    await until(() => expect(host.textContent).toContain('重試商品分析'));
    const tabs = button('📦 ABC Product Analysis').parentElement!;
    expect(tabs.style.flexWrap).toBe('wrap');
    expect(tabs.contains(button('🏢 Supplier Ranking'))).toBe(true);
});

it('does not retain supplier names from an older API or allow a restricted reader to query them', async () => {
    const old = { ...products, products: [{ ...products.products[0], supplierName: 'UPSTREAM_SUPPLIER' }] };
    api.get.mockImplementation(async (url: string) => envelope(url.includes('product-abc') ? old : suppliers));
    mount();
    await until(() => expect(host.textContent).toContain('UPSTREAM_SUPPLIER'));
    api.get.mockClear();
    mount('reader-a', ['read:analytics', 'read:reports', 'read:products']);
    expect(host.textContent).not.toContain('UPSTREAM_SUPPLIER');
    await until(() => expect(host.textContent).toContain('SYNTHETIC_PRODUCT'));
    expect(host.textContent).not.toContain('UPSTREAM_SUPPLIER');
    await click('🏢 Supplier Ranking');
    expect(host.textContent).toContain('供應商排行需要');
    expect(host.textContent).not.toContain('SYNTHETIC_RANKING');
    expect(api.get.mock.calls.every(([url]) => String(url).includes('product-abc'))).toBe(true);
    api.get.mockClear();
    mount('reader-a', ['read:analytics', 'read:products', 'read:suppliers']);
    await click('📦 ABC Product Analysis');
    expect(host.textContent).toContain('商品分析需要');
    expect(host.textContent).not.toContain('SYNTHETIC_PRODUCT');
    expect(api.get).not.toHaveBeenCalled();
});
