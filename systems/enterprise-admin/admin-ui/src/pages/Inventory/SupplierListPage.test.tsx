import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextType } from '../../hooks/authContext';
import { currentAuthGeneration } from '../../api/authSession';
import Page from './SupplierListPage';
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
const permissions = ['read:suppliers', 'create:suppliers', 'update:suppliers'];
const auth = (id: string, grants: string[]): AuthContextType => ({ user: { id, email: 'synthetic@example.test', fullName: 'Synthetic', roles: [], permissions: grants }, loading: false,
    login: async () => {}, logout: () => {}, demoLogin: () => {}, hasPermission: permission => grants.includes(permission) });
function mount(id: string | null = 'reader-a', grants = permissions) {
    const context = id ? auth(id, grants) : { ...auth('unused', []), user: null, loading: true };
    act(() => root.render(<AuthContext.Provider value={context}>
        <QueryClientProvider client={client}><Page /></QueryClientProvider>
    </AuthContext.Provider>));
}
const readerKey = () => ['inventory', 'suppliers', JSON.stringify(['reader-a', currentAuthGeneration(), permissions]), { readerId: 'reader-a' }];
async function until(check: () => void) { await vi.waitFor(async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); check(); }); }
function button(name: string) { const found = [...host.querySelectorAll('button')].find(element => element.textContent?.trim() === name); expect(found).toBeDefined(); return found!; }
async function click(name: string) { await until(() => { button(name); }); await act(async () => { button(name).click(); }); }
async function refresh(key: string[]) { await act(async () => { await client.refetchQueries({ queryKey: key }); }); }
const failure = (status: number) => ({ response: { status } });

const supplier = { id: 's', name: 'SYNTHETIC_CONTACT', email: 'fixture@example.test', phone: '000', deliveryReliability: 0, defectRate: 0 };
const supplierList = (data: unknown[]) => ({ status: 200, data: { success: true, data } });
const success = () => Promise.resolve(supplierList([supplier]));
describe('supplier reader with real QueryClient', () => {
    it('distinguishes loading, initial failure, recovery and successful empty', async () => {
        let reject!: (error: unknown) => void; api.get.mockImplementation(() => new Promise((_resolve, fail) => { reject=fail; })); mount();
        expect(host.textContent).toContain('Loading suppliers'); expect(host.textContent).not.toContain('No suppliers found');
        await act(async () => { reject(failure(500)); }); await until(() => expect(host.textContent).toContain('重試供應商清單'));
        api.get.mockResolvedValue(supplierList([])); await click('重試供應商清單'); await until(() => expect(host.textContent).toContain('No suppliers found'));
    });
    it('marks retained data stale and retries without supplier mutations', async () => {
        api.get.mockImplementation(success); mount(); await until(() => expect(host.textContent).toContain('SYNTHETIC_CONTACT'));
        api.get.mockRejectedValue(failure(500)); await refresh(['inventory','suppliers']);
        await until(() => expect(host.textContent).toContain('可能已過期')); expect(host.textContent).toContain('SYNTHETIC_CONTACT');
        api.get.mockImplementation(success); await click('重試供應商清單'); await until(() => expect(host.querySelector('[role="alert"]')).toBeNull());
        expect(api.post).not.toHaveBeenCalled(); expect(api.put).not.toHaveBeenCalled();
    });
    it.each([401,403])('hides cached contacts and open edit draft on %s; reload does not resurrect draft', async status => {
        api.get.mockImplementation(success); mount(); await until(() => expect(host.textContent).toContain('SYNTHETIC_CONTACT')); await click('Edit');
        expect(host.querySelector('input')?.value).toBe('SYNTHETIC_CONTACT');
        api.get.mockRejectedValue(failure(status)); await refresh(['inventory','suppliers']);
        await until(() => expect(host.textContent).toContain('存取被拒絕')); expect(host.textContent).not.toContain('SYNTHETIC_CONTACT');
        expect(host.querySelector('input')).toBeNull(); expect(host.textContent).not.toContain('Edit'); expect(button('Add Supplier').disabled).toBe(true);
        api.get.mockImplementation(success); await click('重試供應商清單'); await until(() => expect(host.textContent).toContain('SYNTHETIC_CONTACT'));
        expect(host.querySelector('input')).toBeNull(); expect(api.post).not.toHaveBeenCalled(); expect(api.put).not.toHaveBeenCalled();
    });
    it('aborts the actual GET observer on unmount; late response cannot populate canceled cache', async () => {
        let signal!: AbortSignal; let resolve!: (value: unknown) => void;
        api.get.mockImplementation((_url: string, options: {signal: AbortSignal}) => { signal=options.signal; return new Promise(done=>{resolve=done;}); });
        mount(); await until(() => expect(signal).toBeDefined());
        expect(client.getQueryState(readerKey())?.fetchStatus).toBe('fetching');
        act(()=>root.render(null)); expect(signal.aborted).toBe(true);
        await act(async()=>{resolve(supplierList([supplier]));}); expect(client.getQueryData(readerKey())).toBeUndefined();
    });
});

describe('supplier role changes for the same reader', () => {
    it('removes contacts and the edit draft without fetching when read access is lost', async () => {
        api.get.mockImplementation(success);
        mount();
        await click('Edit');
        expect(host.querySelector('input')?.value).toBe('SYNTHETIC_CONTACT');
        const before = api.get.mock.calls.length;
        mount('reader-a', ['create:suppliers', 'update:suppliers']);
        expect(host.querySelector('[role="alert"]')?.textContent).toBe('無法讀取供應商，請確認權限。');
        expect(host.textContent).not.toContain('SYNTHETIC_CONTACT');
        expect(host.textContent).not.toContain('fixture@example.test');
        expect(host.querySelector('input,button')).toBeNull();
        await act(async () => { await client.invalidateQueries({ queryKey: ['inventory', 'suppliers'] }); });
        expect(api.get).toHaveBeenCalledTimes(before);
        api.get.mockResolvedValue(supplierList([]));
        mount('reader-a', ['read:suppliers']);
        expect(host.textContent).not.toContain('SYNTHETIC_CONTACT');
        await until(() => expect(host.textContent).toContain('No suppliers found'));
        expect(host.querySelector('form')).toBeNull();
        expect(button('Add Supplier').disabled).toBe(true);
        expect(api.get).toHaveBeenCalledTimes(before + 1);
        expect(api.post).not.toHaveBeenCalled();
        expect(api.put).not.toHaveBeenCalled();
    });
    it.each([
        { extra: [], canAdd: false, canEdit: false },
        { extra: ['create:suppliers'], canAdd: true, canEdit: false },
        { extra: ['update:suppliers'], canAdd: false, canEdit: true },
    ])('enables only the granted supplier action for $extra', async ({ extra, canAdd, canEdit }) => {
        api.get.mockImplementation(success);
        mount('reader-a', ['read:suppliers', ...extra]);
        await until(() => expect(host.textContent).toContain('SYNTHETIC_CONTACT'));
        expect(button('Add Supplier').disabled).toBe(!canAdd);
        expect(button('Edit').disabled).toBe(!canEdit);
        if (!canAdd) await click('Add Supplier');
        if (!canEdit) await click('Edit');
        expect(host.querySelector('form')).toBeNull();
        expect(api.post).not.toHaveBeenCalled();
        expect(api.put).not.toHaveBeenCalled();
    });
});

describe('supplier denial persists by query and authenticated reader', () => {
    it.each([401,403])('keeps denied data hidden through 500, remount, reset and canceled late success (%s)', async status => {
        client.setDefaultOptions({queries:{retry:false,gcTime:Infinity}});
        api.get.mockImplementation(success); mount(); await until(()=>expect(host.textContent).toContain('SYNTHETIC_CONTACT')); await click('Edit');
        api.get.mockRejectedValue(failure(status)); await refresh(['inventory','suppliers']);
        await until(()=>expect(host.textContent).toContain('存取被拒絕'));
        api.get.mockRejectedValue(failure(500)); await click('重試供應商清單');
        await until(()=>expect(client.isFetching()).toBe(0));
        const hidden = () => { expect(host.textContent).not.toContain('fixture@example.test'); expect(host.textContent).not.toContain('Last loaded: 1'); expect(host.textContent).not.toContain('Edit'); expect(button('Add Supplier').disabled).toBe(true); expect(host.querySelector('input')).toBeNull(); };
        hidden(); act(()=>root.render(null)); mount(); await until(()=>expect(client.isFetching()).toBe(0)); hidden();
        // A successful read for another identity cannot unlock reader-a's query.
        api.get.mockResolvedValue(supplierList([])); mount('reader-b'); await until(()=>expect(host.textContent).toContain('No suppliers found'));
        api.get.mockRejectedValue(failure(500)); mount(); await until(()=>expect(client.isFetching()).toBe(0)); hidden();
        let resolve!: (value: unknown)=>void; let signal!: AbortSignal;
        api.get.mockImplementation((_url: string, options: {signal:AbortSignal})=>{signal=options.signal; return new Promise(done=>{resolve=done;});});
        await click('重試供應商清單'); await until(()=>expect(signal).toBeDefined()); hidden();
        await act(async()=>{await client.cancelQueries({queryKey:['inventory','suppliers']});}); expect(signal.aborted).toBe(true);
        await act(async()=>{resolve(supplierList([supplier]));}); hidden();
        // Reset clears React Query's error but cannot clear the denied-read marker.
        act(()=>{void client.resetQueries({queryKey:readerKey(),exact:true});});
        await until(()=>expect(client.isFetching()).toBe(1)); hidden();
        await act(async()=>{resolve(supplierList([supplier]));}); await until(()=>expect(host.textContent).toContain('fixture@example.test'));
        expect(host.querySelector('input')).toBeNull(); expect(button('Add Supplier').disabled).toBe(false);
        expect(api.post).not.toHaveBeenCalled(); expect(api.put).not.toHaveBeenCalled();
    });
    it('hides editor and data immediately on identity change or identity not ready; same-reader empty success unlocks', async () => {
        api.get.mockImplementation(success); mount(); await until(()=>expect(host.textContent).toContain('SYNTHETIC_CONTACT')); await click('Edit');
        api.get.mockImplementation(()=>new Promise(()=>{})); mount('reader-b');
        expect(host.querySelector('input')).toBeNull(); expect(host.textContent).not.toContain('fixture@example.test');
        const before = api.get.mock.calls.length;
        mount(null);
        expect(host.childElementCount).toBe(0);
        expect(host.querySelector('input,button')).toBeNull();
        await act(async () => { await client.invalidateQueries({ queryKey: ['inventory', 'suppliers'] }); });
        await until(() => expect(client.isFetching()).toBe(0));
        expect(api.get).toHaveBeenCalledTimes(before);
        api.get.mockRejectedValue(failure(403)); mount(); await until(()=>expect(host.textContent).toContain('存取被拒絕'));
        api.get.mockResolvedValue(supplierList([])); await click('重試供應商清單'); await until(()=>expect(host.textContent).toContain('No suppliers found'));
        expect(button('Add Supplier').disabled).toBe(false); expect(host.querySelector('input')).toBeNull();
    });
});

it('does not share denial across QueryClients; removing an owner cannot retain its denied rows', async () => {
    client.setDefaultOptions({queries:{retry:false,gcTime:Infinity}});
    api.get.mockImplementation(success); mount(); await until(()=>expect(host.textContent).toContain('SYNTHETIC_CONTACT'));
    api.get.mockRejectedValue(failure(403)); await refresh(['inventory','suppliers']); await until(()=>expect(host.textContent).toContain('存取被拒絕'));
    const deniedClient=client; act(()=>root.render(null));
    client=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:Infinity}}});
    api.get.mockImplementation(success); mount(); await until(()=>expect(host.textContent).toContain('SYNTHETIC_CONTACT'));
    const otherClient=client; act(()=>root.render(null)); client=deniedClient;
    api.get.mockRejectedValue(failure(500)); mount(); await until(()=>expect(host.textContent).toContain('存取被拒絕')); expect(host.textContent).not.toContain('fixture@example.test');
    act(()=>root.render(null)); client.removeQueries({queryKey:['inventory','suppliers']});
    expect(client.getQueriesData({queryKey:['inventory','suppliers']})).toHaveLength(0);
    mount(); await until(()=>expect(host.textContent).toContain('資料尚不可用')); expect(host.textContent).not.toContain('fixture@example.test');
    otherClient.clear();
});

it('does not present an old empty supplier result as a currently successful empty state', async () => {
    api.get.mockResolvedValue(supplierList([])); mount();
    await until(() => expect(host.textContent).toContain('No suppliers found'));
    api.get.mockRejectedValue(failure(500)); await refresh(['inventory', 'suppliers']);
    await until(() => expect(host.textContent).toContain('可能已過期'));
    expect(host.textContent).not.toContain('No suppliers found');
    expect(host.textContent).toContain('Last loaded: 0 suppliers');
    api.get.mockResolvedValue(supplierList([])); await click('重試供應商清單');
    await until(() => expect(host.textContent).toContain('No suppliers found'));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(api.post).not.toHaveBeenCalled(); expect(api.put).not.toHaveBeenCalled();
});


describe('supplier metric missing-value disclosure', () => {
    function metricCells() {
        const cells = host.querySelectorAll('tbody tr:first-child td');
        expect(cells).toHaveLength(6);
        return [cells[3], cells[4]];
    }
    it.each([null, undefined])('shows the existing missing-data marker without a severity badge for %s', async missing => {
        api.get.mockResolvedValue(supplierList([{ ...supplier, deliveryReliability: missing, defectRate: missing }]));
        mount(); await until(() => expect(host.textContent).toContain('SYNTHETIC_CONTACT'));
        for (const cell of metricCells()) {
            expect(cell.textContent).toBe('--');
            expect(cell.querySelector('.badge')).toBeNull();
            expect(cell.textContent).not.toContain('%');
        }
        expect(api.post).not.toHaveBeenCalled(); expect(api.put).not.toHaveBeenCalled();
    });
    it.each([
        [0, 0, 'badge-danger', 'badge-success'],
        [89.99, 2.01, 'badge-danger', 'badge-danger'],
        [90, 2, 'badge-success', 'badge-success'],
        [100, 100, 'badge-success', 'badge-danger'],
    ])('preserves numeric values and existing thresholds (%s / %s)', async (reliability, defect, reliabilityClass, defectClass) => {
        api.get.mockResolvedValue(supplierList([{ ...supplier, deliveryReliability: reliability, defectRate: defect }]));
        mount(); await until(() => expect(host.textContent).toContain('SYNTHETIC_CONTACT'));
        const [reliabilityCell, defectCell] = metricCells();
        expect(reliabilityCell.textContent).toBe(`${reliability}%`);
        expect(defectCell.textContent).toBe(`${defect}%`);
        expect(reliabilityCell.querySelector('.badge')?.classList.contains(String(reliabilityClass))).toBe(true);
        expect(defectCell.querySelector('.badge')?.classList.contains(String(defectClass))).toBe(true);
    });
    it('submits an existing missing metric as null and keeps an actual zero', async () => {
        api.get.mockResolvedValue(supplierList([{ ...supplier, deliveryReliability: null, defectRate: 0 }]));
        api.put.mockImplementation(async (_url: string, payload: object) => ({
            status: 200, data: { success: true, data: { ...supplier, ...payload } },
        }));
        mount();
        await click('Edit');
        const fields = host.querySelectorAll<HTMLInputElement>('form input[type=number]');
        expect([...fields].map(field => field.value)).toEqual(['', '0']);
        await click('Save Changes');
        expect(api.put).toHaveBeenCalledWith('/inventory/suppliers/s', expect.objectContaining({
            deliveryReliability: null,
            defectRate: 0,
        }), { _retry: true, timeout: 15000 });
        expect(api.put).toHaveBeenCalledTimes(1);
        await until(() => expect(host.querySelector('form')).toBeNull());
    });
    it('keeps missing metrics distinct from zero through stale refresh and recovery', async () => {
        api.get.mockResolvedValue(supplierList([{ ...supplier, deliveryReliability: null, defectRate: null }]));
        mount(); await until(() => expect(host.textContent).toContain('SYNTHETIC_CONTACT'));
        api.get.mockRejectedValue(failure(500)); await refresh(['inventory', 'suppliers']);
        await until(() => expect(host.textContent).toContain('可能已過期'));
        expect(metricCells().map(cell => cell.textContent)).toEqual(['--', '--']);
        api.get.mockImplementation(success); await click('重試供應商清單');
        await until(() => expect(metricCells().map(cell => cell.textContent)).toEqual(['0%', '0%']));
        expect(api.post).not.toHaveBeenCalled(); expect(api.put).not.toHaveBeenCalled();
    });
});
