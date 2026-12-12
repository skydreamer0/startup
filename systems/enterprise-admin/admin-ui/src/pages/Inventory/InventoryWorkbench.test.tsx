import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { useState } from 'react';
import { AuthContext } from '../../hooks/authContext';
import InventoryWorkbench from './InventoryWorkbench';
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
                { ...body, data: { ...observation, error: { code: 'STALE' } } },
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
