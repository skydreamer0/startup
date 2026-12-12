import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { useState } from 'react';
import { AuthContext } from '../../hooks/authContext';
import InventoryWorkbench from './InventoryWorkbench';
import * as Assistant from './ExpiryAssistant';
import { advanceAuthGeneration } from '../../api/authSession';
import { getInventoryOverview, type InventoryOverview, type InventoryOverviewItem } from '../../api/inventoryOverview';
const { get }=vi.hoisted(()=>({get:vi.fn()}));
vi.mock('../../api/client',()=>({default:{get}}));

const row:InventoryOverviewItem={id:'p',sku:'SYNTH',name:'隔離測試',categoryName:null,categoryId:null,strength:null,stockUnitLabel:null,bookQuantity:90,sellableQuantity:null,quarantineQuantity:0,blockedQuantity:0,reservedQuantity:0,expiredQuantity:null,nearExpiryQuantity:null,safetyStock:null,nextExpiryDate:null,bookStockoutState:'nonzero',sellableStockoutState:'unknown',dataQuality:'incomplete',reasonCodes:['COVERAGE_UNPROVEN'],locations:[{id:'l',code:'A01',name:'前架'}],locationCount:1};
const data:InventoryOverview={observedAt:'2026-12-09T00:01:00Z',storeId:'store',page:1,limit:25,total:41,summary:{matchedProducts:41,reorder:null,sellableZero:13,bookZero:1,nearExpiry:2,expired:4,restricted:5,review:7},items:[row],categories:[{id:'c',name:'合成分類'}]};
const clients:QueryClient[]=[];
const ok=(part:Partial<InventoryOverview>={})=>({status:200,data:{success:true,data:{...data,...part}}});
function setup(path='/inventory?view=workbench'){
    const client=new QueryClient({defaultOptions:{queries:{retry:false}}});clients.push(client);
    function Harness(){
        const [allowed,setAllowed]=useState(true);
        return <AuthContext.Provider value={{loading:false,user:{id:'u',email:'u@example.invalid',fullName:'合成人員',roles:[],permissions:[]},hasPermission:()=>allowed,login:vi.fn(),logout:vi.fn(),demoLogin:vi.fn()}}>
            <button onClick={()=>setAllowed(false)}>測具撤權</button><InventoryWorkbench/></AuthContext.Provider>;
    }
    return render(<MemoryRouter initialEntries={[path]}><QueryClientProvider client={client}><Harness/></QueryClientProvider></MemoryRouter>);
}
beforeEach(()=>{get.mockReset().mockResolvedValue(ok());});
afterEach(()=>{cleanup();clients.splice(0).forEach(c=>c.clear());});
describe('門市工作台：唯讀數量與查詢安全',()=>{
    it('never derives card totals from rows or treats unknown as zero',async()=>{
        setup();const button=await screen.findByRole('button',{name:/隔離測試/});
        expect(screen.getByRole('button',{name:'可售缺貨 13'})).toBeInTheDocument();
        expect(screen.getByRole('button',{name:'待補貨 未確認'})).toBeDisabled();fireEvent.click(button);
        const detail=screen.getByRole('complementary');
        expect(within(detail).getByText('90（單位待確認）')).toBeInTheDocument();
        expect(within(detail).getByText('門市庫存紀錄涵蓋範圍未確認')).toBeInTheDocument();
        fireEvent.keyDown(detail,{key:'Escape'});await waitFor(()=>expect(button).toHaveFocus());
    });
    it('clears selected detail, numbers and row if scope revoked',async()=>{
        setup();fireEvent.click(await screen.findByRole('button',{name:/隔離測試/}));
        fireEvent.click(screen.getByText('測具撤權'));expect(screen.getByRole('alert')).toHaveTextContent('權限不足');
        expect(screen.queryByRole('complementary')).not.toBeInTheDocument();expect(screen.queryByText('隔離測試')).not.toBeInTheDocument();
    });
    it.each([403,500])('hides prior rows on HTTP %i; never empty stock',async status=>{
        setup();await screen.findByRole('button',{name:/隔離測試/});
        get.mockRejectedValueOnce({isAxiosError:true,response:{status}});
        fireEvent.change(screen.getByLabelText('分類'),{target:{value:'c'}});
        expect(await screen.findByRole('alert')).toHaveTextContent(status===403?'權限不足':'不能判定缺貨');
        expect(screen.queryByText('隔離測試')).not.toBeInTheDocument();
    });
    it.each<Partial<InventoryOverviewItem>>([
        { sellableQuantity: null, sellableStockoutState: 'nonzero' },
        { sellableQuantity: -2, sellableStockoutState: 'nonzero' },
        { sellableQuantity: 50, sellableStockoutState: 'unknown' },
    ])('discards the prior page for an impossible sellable observation %j', async patch => {
        setup();
        await screen.findByRole('button', { name: /隔離測試/ });
        get.mockResolvedValueOnce(ok({ items: [{ ...row, ...patch, name: '應拒絕的回應' }] }));
        fireEvent.change(screen.getByLabelText('分類'), { target: { value: 'c' } });
        expect(await screen.findByRole('alert')).toHaveTextContent('不能判定缺貨');
        expect(screen.queryByText('隔離測試')).not.toBeInTheDocument();
        expect(screen.queryByText('應拒絕的回應')).not.toBeInTheDocument();
        expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    });
    it('does not show slow old replies after filter changes',async()=>{
        let finish!:(x:unknown)=>void;get.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
        setup();fireEvent.change(screen.getByLabelText('狀態'),{target:{value:'review'}});
        get.mockResolvedValue(ok({items:[]}));await screen.findByRole('button',{name:/隔離測試/});
        finish(ok({items:[{...row,id:'old',name:'舊門市項目'}]}));
        expect(screen.queryByText('舊門市項目')).not.toBeInTheDocument();
        expect(get.mock.calls[get.mock.calls.length-1]?.[1].params.risk).toBe('review');
    });
    it('distinguishes valid zero from null, filtering is server side',async()=>{
        get.mockResolvedValueOnce(ok({items:[{...row,sellableQuantity:0,sellableStockoutState:'zero',dataQuality:'confirmed'}]}));
        setup('/inventory?view=workbench&risk=sellable-zero&q=SYNTH&categoryId=c');
        const r=(await screen.findByRole('button',{name:/隔離測試/})).closest('tr')!;
        expect(r.querySelector('[data-label="可售"]')).toHaveTextContent('0（單位待確認）');
        expect(within(r).getByText('可售缺貨')).toBeInTheDocument();
        expect(get).toHaveBeenCalledWith('/inventory/operations/overview',expect.objectContaining({params:{q:'SYNTH',categoryId:'c',page:1,limit:25,risk:'sellable-zero'}}));
    });
    it('keeps conflicting original signed observations for review and not sale',async()=>{
        get.mockResolvedValueOnce(ok({items:[{...row,dataQuality:'mismatch',sourceObservations:{storedBalanceQuantity:'80',physicalBatchProjection:'-5'},reasonCodes:['NEGATIVE_QUANTITY']}]}));
        setup();fireEvent.click(await screen.findByRole('button',{name:/隔離測試/}));const pane=screen.getByRole('complementary');
        expect(within(pane).getByText('-5')).toBeInTheDocument();expect(within(pane).getByText('帳差來源（非可售量）')).toBeInTheDocument();
        expect(within(pane).getByText('帳量為負數')).toBeInTheDocument();
    });
    it.each([202, 204])('withholds the page despite a valid body on HTTP %i', async status => {
        setup();
        await screen.findByRole('button', { name: /隔離測試/ });
        get.mockResolvedValueOnce({ ...ok(), status });
        fireEvent.change(screen.getByLabelText('分類'), { target: { value: 'c' } });
        expect(await screen.findByRole('alert')).toHaveTextContent('不能判定缺貨');
        expect(screen.queryByText('隔離測試')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '可售缺貨 13' })).not.toBeInTheDocument();
    });
    it('preserves the overview request, accepts the old body and v2, and rejects mixed versions', async () => {
        const filter = { q: '', categoryId: '', page: 1, limit: 25, risk: 'all' as const };
        const signal = new AbortController().signal;
        for (const observation of [data, { ...data, schemaVersion: 2 }]) {
            const body = { success: true, data: observation };
            get.mockResolvedValueOnce({ status: 200, data: body });
            await expect(getInventoryOverview(filter, signal)).resolves.toEqual(observation);
            expect(get).toHaveBeenLastCalledWith('/inventory/operations/overview', {
                params: { ...filter, q: undefined, categoryId: undefined }, signal,
            });
            for (const invalid of [{ ...body, version: 99 }, { ...body, error: { code: 'NOT_FOUND' } },
                { ...body, data: { ...observation, resultVersion: 99 } }, { ...body, data: { ...observation, schemaVersion: 3 } }]) {
                get.mockResolvedValueOnce({ status: 200, data: invalid });
                await expect(getInventoryOverview(filter, signal)).rejects.toThrow();
            }
        }
    });
    it('rejects wrong-page, malformed, and duplicate-ID responses',async()=>{
        for(const body of [ok({page:2}),ok({items:[row,row]}),ok({items:[{...row,nextExpiryDate:'2026-13-99'}]})]){
            get.mockResolvedValueOnce(body);await expect(getInventoryOverview({q:'',categoryId:'',page:1,limit:25,risk:'all'},new AbortController().signal)).rejects.toThrow('不完整');
        }
    });
});

const extension = (overrides: Record<string, unknown> = {}) => ({ status: 200, data: { success: true, data: {
    id: 'near-expiry-assistant', slot: 'inventory.workbench', version: 1, storeId: 'store',
    config: { previewLimit: 2 }, ...overrides,
} } });
const expiryRows = [
    { ...row, name: '待確認來源' },
    { ...row, id: 'late', name: '較晚到期', expiredQuantity: 0, nearExpiryQuantity: 5, nextExpiryDate: '2027-01-03' },
    { ...row, id: 'first', name: '下批接近到期', expiredQuantity: 0, nearExpiryQuantity: 3, nextExpiryDate: '2026-12-29' },
    { ...row, id: 'today', name: '有到期庫存', expiredQuantity: 7, nearExpiryQuantity: 2, nextExpiryDate: '2027-01-03', stockUnitLabel: '袋' },
];
const toggle = () => screen.getByRole('button', { name: '效期助理' });
const slot = () => within(screen.getByRole('region', { name: '效期助理' }));
describe('效期助理的唯讀工作台插槽', () => {
    it('reuses only the current page, separates unknown coverage, and returns focus to the opener', async () => {
        get.mockResolvedValueOnce(ok({ items: expiryRows })).mockResolvedValueOnce(extension());
        setup('/inventory?view=workbench&q=SYNTH&categoryId=c');
        await screen.findByText('有到期庫存');
        expect(get).toHaveBeenCalledTimes(1);
        fireEvent.click(toggle());
        await slot().findByText(/已確認 3 項/);
        expect(slot().getByText(/1 項效期數量未確認/)).toBeInTheDocument();
        expect(slot().getByRole('list').children).toHaveLength(2);
        expect(slot().queryByText('較晚到期')).not.toBeInTheDocument();
        expect(slot().getByText(/今日到期或已過期 7 袋/)).toBeInTheDocument();
        expect(slot().getByText(/30 天內到期 2 袋/)).toBeInTheDocument();
        expect(slot().getByText(/3（單位待確認）/)).toBeInTheDocument();
        const first = slot().getAllByRole('button')[0];
        expect(first).toHaveTextContent('有到期庫存');
        expect(get).toHaveBeenCalledTimes(2);
        fireEvent.click(first);
        fireEvent.keyDown(screen.getByRole('complementary'), { key: 'Escape' });
        await waitFor(() => expect(first).toHaveFocus());
        fireEvent.click(slot().getByRole('button', { name: /今日到期或已過期（4 項）/ }));
        await waitFor(() => expect(get).toHaveBeenLastCalledWith('/inventory/operations/overview', expect.objectContaining({
            params: { q: 'SYNTH', categoryId: 'c', page: 1, limit: 25, risk: 'expired' },
        })));
        expect(screen.queryByRole('region', { name: '效期助理' })).not.toBeInTheDocument();
        expect(screen.getByLabelText('狀態')).toHaveFocus();
    });

    it.each([202, 204, 206])('rejects an unconfirmed overview or descriptor even with a valid body, HTTP %i', async status => {
        get.mockResolvedValueOnce({ ...ok(), status });
        await expect(getInventoryOverview({ q: '', categoryId: '', page: 1, limit: 25, risk: 'all' },
            new AbortController().signal)).rejects.toThrow();
        get.mockResolvedValueOnce(ok({ items: expiryRows })).mockResolvedValueOnce({ ...extension(), status });
        setup();
        fireEvent.click(await screen.findByRole('button', { name: '效期助理' }));
        await slot().findByRole('alert');
        expect(slot().queryByRole('list')).not.toBeInTheDocument();
        expect(screen.getByText('有到期庫存')).toBeInTheDocument();
    });

    it('rejects explicit non-v2 overview metadata without interpreting it as stock', async () => {
        for (const bad of [{ schemaVersion: 3 }, { version: null }, { error: { code: 'NOT_READY' } }]) {
            get.mockResolvedValueOnce({ ...ok(), data: { ...ok().data, ...bad } });
            await expect(getInventoryOverview({ q: '', categoryId: '', page: 1, limit: 25, risk: 'all' },
                new AbortController().signal)).rejects.toThrow();
        }
    });

    it('rechecks disabled, unsupported and re-enabled contracts on each explicit open or retry', async () => {
        get.mockResolvedValueOnce(ok({ items: expiryRows })).mockResolvedValueOnce(extension({ config: null }))
            .mockResolvedValueOnce(extension({ version: 2 })).mockResolvedValueOnce(extension());
        setup(); await screen.findByText('有到期庫存');
        fireEvent.click(toggle());
        await slot().findByText(/本店未啟用/);
        expect(slot().queryByRole('list')).not.toBeInTheDocument();
        fireEvent.click(toggle()); fireEvent.click(toggle());
        fireEvent.click(await slot().findByRole('button', { name: '重試' }));
        await slot().findByText(/已確認 3 項/);
    });

    it.each([401, 403, 'wrong-store'])('rechecks the host and discards the old snapshot on %s', async failure => {
        const denied = { isAxiosError: true, response: { status: 403 } };
        get.mockResolvedValueOnce(ok({ items: expiryRows }));
        if (failure === 'wrong-store') get.mockResolvedValueOnce(extension({ storeId: 'other' }));
        else get.mockRejectedValueOnce({ ...denied, response: { status: failure } });
        get.mockRejectedValueOnce(denied);
        setup(); await screen.findByText('有到期庫存'); fireEvent.click(toggle());
        await screen.findByText(/權限不足/);
        expect(screen.queryByText('有到期庫存')).not.toBeInTheDocument();
    });

    it('drops late configuration after a session switch, even for the same user ID', async () => {
        let finish!: (response: unknown) => void;
        get.mockResolvedValueOnce(ok({ items: expiryRows })).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        setup(); await screen.findByText('有到期庫存'); fireEvent.click(toggle());
        const signal = get.mock.calls[1][1].signal;
        act(() => advanceAuthGeneration());
        await screen.findByText('隔離測試');
        expect(signal.aborted).toBe(true);
        await act(async () => finish(extension()));
        expect(toggle()).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByText('有到期庫存')).not.toBeInTheDocument();
    });

    it('times out a stalled reader, stops the request, and keeps the stock list usable', async () => {
        get.mockResolvedValueOnce(ok()).mockImplementationOnce(() => new Promise(() => {}));
        setup(); const product = await screen.findByRole('button', { name: /隔離測試/ });
        vi.useFakeTimers();
        try {
            fireEvent.click(toggle());
            act(() => vi.advanceTimersByTime(5000));
            expect(get.mock.calls[1][1].signal.aborted).toBe(true);
            expect(slot().getByRole('alert')).toHaveTextContent('無法開啟');
            fireEvent.click(product);
            expect(screen.getByRole('complementary')).toBeInTheDocument();
        } finally { vi.useRealTimers(); }
    });

    it('contains a component failure and can reopen without losing the inventory list', async () => {
        const crash = vi.spyOn(Assistant, 'ExpiryAssistant').mockImplementation(() => { throw new Error('synthetic'); });
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            get.mockResolvedValueOnce(ok()).mockResolvedValue(extension());
            setup(); await screen.findByText('隔離測試'); fireEvent.click(toggle());
            expect(await slot().findByRole('alert')).toHaveTextContent('助理無法顯示');
            expect(screen.getByText('隔離測試')).toBeInTheDocument();
            crash.mockRestore();
            fireEvent.click(toggle()); fireEvent.click(toggle());
            await slot().findByText(/1 項效期數量未確認/);
        } finally { crash.mockRestore(); log.mockRestore(); }
    });
});
