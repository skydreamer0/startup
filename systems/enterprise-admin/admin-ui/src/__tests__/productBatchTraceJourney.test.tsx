import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextType } from '../hooks/authContext';
import { advanceAuthGeneration } from '../api/authSession';
import ProductBatchesView from '../pages/Inventory/ProductBatchesView';
const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../api/client', () => ({ default: { get, post, put: post, delete: post } }));
const row = (id: string) => ({ id: `batch-${id}`, productId: id, tenantId: 'tenant-a', batchNumber: `LOT-${id}`, expiryDate: '2099-01-01', quantity: 7, status: 'QUARANTINE', product: { id, name: `商品 ${id}`, sku: id } });
const detail = (id: string) => ({ success: true, data: { ...row(id), receiptMovements: [], saleAllocations: [], _count: { saleAllocations: 0 } } });
let traceRead: (id: string, signal: AbortSignal) => Promise<unknown>;
let client: QueryClient;
function Harness() {
    const [productId, setProduct] = useState('a');
    const [userId, setUser] = useState('reader-a');
    const [allowed, setAllowed] = useState(true);
    const auth: AuthContextType = { user: { id: userId, email: 'synthetic@example.test', fullName: 'Reader', roles: [], permissions: allowed ? ['read:products'] : [] }, loading: false, hasPermission: () => allowed, login: vi.fn(), demoLogin: vi.fn(), logout: vi.fn() };
    return <AuthContext.Provider value={auth}>
        <button onClick={() => setProduct('b')}>Navigate B</button>
        <button onClick={() => setUser('reader-b')}>Change identity</button>
        <button onClick={() => setAllowed(false)}>Revoke</button>
        <ProductBatchesView productId={productId} onBack={() => setProduct('b')} />
    </AuthContext.Provider>;
}
function setup() { client = new QueryClient({ defaultOptions: { queries: { retry: false } } }); return render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>); }
beforeEach(() => {
    vi.resetAllMocks();
    traceRead = async id => ({ status: 200, data: detail(id) });
    get.mockImplementation(async (path: string, options: { params?: { productId: string }; signal: AbortSignal }) => path === '/product-batches'
        ? { status: 200, data: { success: true, data: [row(options.params!.productId)] } }
        : traceRead(path.replace('/product-batches/batch-', ''), options.signal));
});
afterEach(() => { cleanup(); client?.clear(); onlineManager.setOnline(true); expect(post).not.toHaveBeenCalled(); });
const open = async () => { const button = await screen.findByRole('button', { name: '查看批次 LOT-a 的來源與售出分攤' }); button.focus(); fireEvent.click(button); return button; };
describe('product scoped batch trace entry', () => {
    it('opens the existing read-only trace from the product row and restores its exact opener', async () => {
        setup(); const button = await open();
        expect(await screen.findByText('歷史來源未能追溯', { exact: false })).toBeInTheDocument();
        expect(screen.getByRole('dialog')).toHaveAccessibleName('批次 LOT-a：來源與售出分攤');
        expect(screen.getByRole('heading', { name: '批次 LOT-a：來源與售出分攤' })).toHaveFocus();
        fireEvent.click(screen.getByRole('button', { name: '關閉來源明細' }));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument(); expect(button).toHaveFocus();
    });
    it('returns to the tapped product row when focus stayed on its table container', async () => {
        setup();
        const button = await screen.findByRole('button', { name: '查看批次 LOT-a 的來源與售出分攤' });
        const region = screen.getByRole('region', { name: '商品批次清單' });
        region.focus();
        expect(region).toHaveFocus();
        fireEvent.click(button);
        await screen.findByText('歷史來源未能追溯', { exact: false });
        fireEvent.click(screen.getByRole('button', { name: '關閉來源明細' }));
        expect(button).toHaveFocus();
    });
    it.each(['Navigate B', 'Change identity', 'Revoke'])('invalidates a pending detail on %s without late publication', async action => {
        let release!: (value: unknown) => void; let signal!: AbortSignal;
        traceRead = async (_id, current) => { signal = current; return new Promise(done => { release = done; }); };
        setup(); await open(); await waitFor(() => expect(signal).toBeDefined());
        fireEvent.click(screen.getByRole('button', { name: action }));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(signal.aborted).toBe(true);
        await act(async () => release({ status: 200, data: detail('a') }));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(screen.queryByText('歷史來源未能追溯', { exact: false })).not.toBeInTheDocument();
    });
});

describe('batch-list request generation invalidates trace selection', () => {
    it('discards an open trace and late results on a new session with the same user and product', async () => {
        let releaseTrace!: (value: unknown) => void;
        let releaseList!: (value: unknown) => void;
        let signal!: AbortSignal;
        traceRead = (_id, active) => {
            signal = active;
            return new Promise(resolve => { releaseTrace = resolve; });
        };
        setup(); await open();
        await waitFor(() => expect(signal).toBeDefined());
        get.mockImplementationOnce(() => new Promise(resolve => { releaseList = resolve; }));
        act(() => { advanceAuthGeneration(); });
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(screen.queryByText('LOT-a')).not.toBeInTheDocument();
        await waitFor(() => expect(signal.aborted).toBe(true));
        await act(async () => releaseTrace({ status: 200, data: detail('a') }));
        expect(screen.queryByText(/歷史來源未能追溯/)).not.toBeInTheDocument();
        await act(async () => releaseList({ status: 200, data: { success: true, data: [{ ...row('a'), batchNumber: 'NEW' }] } }));
        expect(await screen.findByText('NEW')).toBeVisible();
        expect(get).toHaveBeenCalledTimes(3);
    });
    it('withholds the previous lot during a paused refresh, including the wait after reconnect', async () => {
        let release!: (value: unknown) => void;
        setup(); await screen.findByText('LOT-a');
        get.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        await act(async () => {
            onlineManager.setOnline(false);
            await client.invalidateQueries({ queryKey: ['product-batches-read'] });
        });
        expect(await screen.findByRole('alert')).toHaveTextContent('批次查詢已暫停');
        expect(screen.queryByText('LOT-a')).not.toBeInTheDocument();
        expect(screen.queryByText(/沒有批次資料/)).not.toBeInTheDocument();
        expect(get).toHaveBeenCalledTimes(1);
        act(() => onlineManager.setOnline(true));
        await waitFor(() => expect(release).toBeDefined());
        expect(screen.queryByText('LOT-a')).not.toBeInTheDocument();
        await act(async () => release({ status: 200, data: { success: true, data: [] } }));
        expect(await screen.findByText(/沒有批次資料/)).toBeVisible();
        expect(get).toHaveBeenCalledTimes(2);
    });
    it('can leave an initially paused batch read without sending a delayed request', async () => {
        onlineManager.setOnline(false);
        const view = setup();
        expect(await screen.findByRole('alert')).toHaveTextContent('批次查詢已暫停');
        expect(screen.getByRole('button', { name: '返回商品清單' })).toBeEnabled();
        view.unmount();
        await act(async () => onlineManager.setOnline(true));
        expect(get).not.toHaveBeenCalled();
    });
    it.each(['same lot', 'lot removed', 'moved focus'])('recovers keyboard position after the trace is invalidated: %s', async mode => {
        setup(); await open(); await screen.findByText(/歷史來源未能追溯/);
        let release!: (value: unknown) => void;
        get.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        act(() => { void client.invalidateQueries({ queryKey: ['product-batches-read'] }); });
        await screen.findByText(/正在載入商品批次/);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        const back = screen.getByRole('button', { name: '返回商品清單' });
        if (mode === 'moved focus') back.focus();
        const rows = mode === 'lot removed' ? [{ ...row('a'), id: 'another-batch' }] : [row('a')];
        await act(async () => release({ status: 200, data: { success: true, data: rows } }));
        const entry = await screen.findByRole('button', { name: '查看批次 LOT-a 的來源與售出分攤' });
        const target = mode === 'moved focus' ? back : mode === 'lot removed' ? screen.getByRole('heading', { name: '商品批次' }) : entry;
        await waitFor(() => expect(target).toHaveFocus());
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    it.each(['updated row', 'structurally shared same-millisecond body', 'failed list'])('cancels pending detail on immediate refetch: %s', async mode => {
        let release!: (value: unknown) => void; let pendingSignal!: AbortSignal;
        traceRead = async (_id, signal) => { pendingSignal = signal; return new Promise(done => { release = done; }); };
        setup(); await open(); await waitFor(() => expect(pendingSignal).toBeDefined());
        const key = client.getQueryCache().find({ queryKey: ['product-batches-read'], exact: false })!.queryKey;
        const previous = client.getQueryState(key)!;
        const sameTimestamp = mode === 'structurally shared same-millisecond body' ? vi.spyOn(Date, 'now').mockReturnValue(previous.dataUpdatedAt) : null;
        get.mockImplementationOnce(async () => {
            if (mode === 'failed list') throw new Error('Synthetic list refetch failure');
            return { status: 200, data: { success: true, data: [{ ...row('a'), ...(mode === 'updated row' ? { batchNumber: 'UPDATED-LOT-a' } : {}) }] } };
        });
        try {
            await act(async () => { await client.invalidateQueries({ queryKey: key }); });
            if (mode === 'failed list') expect(await screen.findByRole('alert')).toHaveTextContent('讀取失敗不代表沒有批次');
            else await screen.findByRole('button', { name: `查看批次 ${mode === 'updated row' ? 'UPDATED-LOT-a' : 'LOT-a'} 的來源與售出分攤` });
            await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
            expect(pendingSignal.aborted).toBe(true);
            if (sameTimestamp) {
                expect(client.getQueryState(key)!.dataUpdatedAt).toBe(previous.dataUpdatedAt);
                expect(client.getQueryData(key)).toBe(previous.data);
            }
            await act(async () => release({ status: 200, data: detail('a') }));
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
            expect(screen.queryByText('歷史來源未能追溯', { exact: false })).not.toBeInTheDocument();
        } finally { sameTimestamp?.mockRestore(); }
    });
    it('does not invalidate the current trace when another product fetches', async () => {
        setup(); await open(); await screen.findByText('歷史來源未能追溯', { exact: false });
        const [, scope] = client.getQueryCache().find({ queryKey: ['product-batches-read'], exact: false })!.queryKey;
        await act(async () => { await client.fetchQuery({ queryKey: ['product-batches-read', scope, 'other-product'], queryFn: async () => [] }); });
        expect(screen.getByRole('dialog')).toHaveAccessibleName('批次 LOT-a：來源與售出分攤');
        fireEvent.click(screen.getByRole('button', { name: '關閉來源明細' }));
        expect(screen.getByRole('button', { name: '查看批次 LOT-a 的來源與售出分攤' })).toHaveFocus();
    });
});

describe('focused trace entry reveals only its own horizontal scroll container', () => {
    function rect(x: number, width: number) { return { x, left: x, right: x + width, y: 464, top: 464, bottom: 508, width, height: 44, toJSON: () => ({}) }; }
    async function arrange(x = 249, scrollLeft = 600, scrollWidth = 900) {
        setup(); const button = await screen.findByRole('button', { name: '查看批次 LOT-a 的來源與售出分攤' });
        const region = screen.getByRole('region', { name: '商品批次清單' });
        Object.defineProperties(region, { clientLeft: { value: 1 }, clientWidth: { value: 236 }, scrollWidth: { value: scrollWidth }, scrollLeft: { value: scrollLeft, writable: true }, scrollTop: { value: 17, writable: true } });
        vi.spyOn(region, 'getBoundingClientRect').mockReturnValue(rect(112,238));
        vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(rect(x,129));
        const scroll = vi.fn();Object.defineProperty(region,'scrollTo',{value:scroll,configurable:true});
        const outside=vi.spyOn(window,'scrollTo').mockImplementation(()=>{});
        const unrelated=document.createElement('div');unrelated.className='product-table-scroll';const unrelatedScroll=vi.fn();Object.defineProperty(unrelated,'scrollTo',{value:unrelatedScroll});document.body.append(unrelated);
        return {button,region,scroll,outside,unrelated,unrelatedScroll};
    }
    it('corrects the hosted stable28px clipping on actual focus and focus return without vertical/page scrolling', async () => {
        const t=await arrange();
        try {
            t.button.focus();expect(t.button).toHaveFocus();
            // Client edge349 plus6px ring clearance:378+6-349=35, not a fixed jump to the end.
            expect(t.scroll).toHaveBeenCalledWith({left:635,behavior:'instant'});
            expect(t.region.scrollTop).toBe(17);expect(t.outside).not.toHaveBeenCalled();expect(t.unrelatedScroll).not.toHaveBeenCalled();
            fireEvent.click(t.button);await screen.findByRole('dialog');t.scroll.mockClear();
            fireEvent.click(screen.getByRole('button',{name:'關閉來源明細'}));
            expect(t.button).toHaveFocus();expect(t.scroll).toHaveBeenCalledWith({left:635,behavior:'instant'});
        } finally { t.outside.mockRestore();t.unrelated.remove(); }
    });
    it.each([{x:200,current:600,width:900,expected:null},{x:105,current:10,width:900,expected:0},{x:249,current:650,width:900,expected:664}])('uses nearest bounded scroll and avoids an already-visible entry: $x/$current', async ({x,current,width,expected}) => {
        const t=await arrange(x,current,width);
        try { t.button.focus();if(expected===null)expect(t.scroll).not.toHaveBeenCalled();else expect(t.scroll).toHaveBeenCalledExactlyOnceWith({left:expected,behavior:'instant'});expect(t.outside).not.toHaveBeenCalled();expect(t.unrelatedScroll).not.toHaveBeenCalled(); }
        finally { t.outside.mockRestore();t.unrelated.remove(); }
    });
    it('does not scroll a disabled trace control', async () => {
        const t=await arrange();
        try { (t.button as HTMLButtonElement).disabled=true;fireEvent.focus(t.button);expect(t.scroll).not.toHaveBeenCalled(); }
        finally { t.outside.mockRestore();t.unrelated.remove(); }
    });
});
