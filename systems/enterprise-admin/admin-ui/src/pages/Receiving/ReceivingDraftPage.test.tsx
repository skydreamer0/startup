import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, Link } from 'react-router-dom';
import { AuthContext, type AuthContextType } from '../../hooks/authContext';
import Page from './ReceivingDraftPage';
const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn() }));
vi.mock('../../api/client', () => ({ default: api }));
const id = '11111111-1111-4111-8111-111111111111';
const payload = { title: '測試草稿', lines: [] };
const saved = { id, tenantId: 'tenant-a', ownerId: 'actor-a', revision: 1, updatedAt: '2026-10-18T00:00:00Z', payload };
const wrap = (data: unknown) => ({ status: 200, data: { success: true, data } });
const auth = (): AuthContextType => ({ user: { id: 'actor-a', email: 'synthetic@example.test', fullName: 'Synthetic', roles: [], permissions: ['read:products','create:products'] }, loading: false, hasPermission: () => true, login: async () => {}, logout() {}, demoLogin() {} });
function mount(value=auth(), url='/receiving') {
 const router=createMemoryRouter([{path:'/receiving',element:<AuthContext.Provider value={value}><Link to="/other">離開連結</Link><Page /></AuthContext.Provider>},{path:'/other',element:<p>其他頁</p>}],{initialEntries:['/other',url],initialIndex:1});
 return {...render(<RouterProvider router={router}/>),router};
}
const emptyProducts = { data: [], total: 0, page: 1, limit: 50 };
beforeEach(() => { vi.resetAllMocks(); api.get.mockImplementation((url: string) => Promise.resolve(wrap(url === '/inventory/products' ? emptyProducts : url === '/receiving-drafts' ? { tenantId: 'tenant-a', ownerId: 'actor-a', data: [], total: 0, page: 1, limit: 50 } : saved))); });
afterEach(cleanup);
it('performs no reads before identity and permission are established', () => { mount({...auth(), loading:true}); expect(api.get).not.toHaveBeenCalled(); });
it('denies unauthorized readers without exposing a list', () => { mount({...auth(), hasPermission:()=>false}); expect(screen.getByRole('alert').textContent).toContain('無權限'); expect(api.get).not.toHaveBeenCalled(); });
it('opens an existing private draft and keeps read-only users from mutations', async () => { mount({...auth(), hasPermission:p=>p==='read:products'}, '/receiving?draft='+id); await screen.findByDisplayValue('測試草稿'); expect((screen.getByText('保存草稿') as HTMLButtonElement).disabled).toBe(true); expect(api.put).not.toHaveBeenCalled(); });
it('creates a new private draft and saves once with CAS zero', async () => {
 api.put.mockImplementation((url:string, body:{payload:typeof payload})=>Promise.resolve(wrap({...saved,id:url.split('/').pop(),payload:body.payload})));
 mount(); await waitFor(()=>expect((screen.getByText('新增私人草稿') as HTMLButtonElement).disabled).toBe(false)); fireEvent.click(screen.getByText('新增私人草稿'));
 await screen.findByLabelText('草稿名稱'); fireEvent.click(screen.getByText('保存草稿')); await waitFor(()=>expect(api.put).toHaveBeenCalledTimes(1));
 expect(api.put.mock.calls[0][1].expectedRevision).toBe(0); expect(api.post).not.toHaveBeenCalled();
});
it('keeps exactly one save action beside draft state, before the line editor', async () => {
  mount(auth(), '/receiving?draft=' + id);
  const title = await screen.findByDisplayValue('測試草稿');
  const panel = screen.getByRole('region', { name: '草稿保存' });
  const editor = screen.getByRole('region', { name: '收貨草稿明細' });
  const save = within(panel).getByRole('button', { name: '保存草稿' }) as HTMLButtonElement;
  expect(screen.getAllByRole('button', { name: '保存草稿' })).toHaveLength(1);
  expect(panel.compareDocumentPosition(editor) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(panel).getByText('伺服器版本 1 · 已保存')).toBeDefined();
  expect(save.disabled).toBe(true);
  fireEvent.change(title, { target: { value: '本頁修改' } });
  expect(within(panel).getByText('伺服器版本 1 · 有未保存變更')).toBeDefined();
  expect(save.disabled).toBe(false);
  expect(api.put).not.toHaveBeenCalled();
});
it('recovers a lost save response with GET without a second PUT', async () => {
 api.put.mockRejectedValue(new Error('lost response')); mount(auth(), '/receiving?draft='+id); const input=await screen.findByDisplayValue('測試草稿'); fireEvent.change(input,{target:{value:' 修改後 '}}); fireEvent.click(screen.getByText('保存草稿'));
 const panel = screen.getByRole('region', { name: '草稿保存' });
 await within(panel).findByRole('button', { name: '查回保存結果' });
 expect(within(panel).getByText('伺服器版本 1 · 保存結果待確認')).toBeDefined();
 expect((within(panel).getByRole('button', { name: '保存草稿' }) as HTMLButtonElement).disabled).toBe(true);
 let finishReadback!: () => void;
 api.get.mockImplementationOnce(() => new Promise(resolve => {
   finishReadback = () => resolve(wrap({...saved,revision:2,payload:{...payload,title:'修改後'}}));
 }));
 const recovery = within(panel).getByRole('button', { name: '查回保存結果' }) as HTMLButtonElement;
 fireEvent.click(recovery);
 expect(within(panel).getByText('伺服器版本 1 · 查回保存結果中')).toBeDefined();
 expect(recovery.disabled).toBe(true);
 expect((within(panel).getByRole('button', { name: '保存草稿' }) as HTMLButtonElement).disabled).toBe(true);
 finishReadback();
 await screen.findByText('查回內容與本次草稿完全一致，已確認保存，沒有再次送出。');
 expect(within(panel).getByText('伺服器版本 2 · 已保存')).toBeDefined();
 expect(within(panel).queryByRole('button', { name: '查回保存結果' })).toBeNull();
 expect(api.put).toHaveBeenCalledTimes(1); expect(api.post).not.toHaveBeenCalled();
});
it('hides the private draft after save authorization denial', async () => {
 api.put.mockRejectedValue({response:{status:403}}); mount(auth(), '/receiving?draft='+id); fireEvent.change(await screen.findByDisplayValue('測試草稿'),{target:{value:'私人資料'}}); fireEvent.click(screen.getByText('保存草稿'));
 await screen.findByText('登入或權限已變更，已隱藏草稿。請重新登入後開啟。'); expect(screen.queryByDisplayValue('私人資料')).toBeNull();
});
it('does not expose a response belonging to another actor', async () => {
  const fallback = api.get.getMockImplementation()!;
  api.get.mockImplementation((url, opts) => url === '/receiving-drafts'
    ? Promise.resolve(wrap({ tenantId: 'tenant-a', ownerId: 'actor-b', data: [], total: 0, page: 1, limit: 50 }))
    : fallback(url, opts));
  mount();
  expect((await screen.findByRole('alert')).textContent).toContain('登入或權限已變更，已隱藏草稿');
  expect(screen.queryByText('新增私人草稿')).toBeNull();
});
it('compares conflicting content without overwriting either side until explicit choice', async () => {
 api.put.mockRejectedValue({response:{status:409}}); mount(auth(),'/receiving?draft='+id); fireEvent.change(await screen.findByDisplayValue('測試草稿'),{target:{value:'本頁版本'}}); fireEvent.click(screen.getByText('保存草稿')); await screen.findByText('查回保存結果');
 api.get.mockResolvedValue(wrap({...saved,revision:3,payload:{...payload,title:'遠端版本'}})); fireEvent.click(screen.getByText('查回保存結果')); await screen.findByRole('region',{name:'伺服器版本比較'}); expect(screen.getByDisplayValue('本頁版本')).toBeDefined(); expect(api.put).toHaveBeenCalledTimes(1);
 fireEvent.click(screen.getByText('保留本頁內容，準備另存下一版')); api.put.mockImplementation((_url:string,body:{payload:typeof payload})=>Promise.resolve(wrap({...saved,revision:4,payload:body.payload})));fireEvent.click(screen.getByText('保存草稿'));await waitFor(()=>expect(api.put).toHaveBeenCalledTimes(2));expect(api.put.mock.calls[1][1].expectedRevision).toBe(3);
});
it('shows historical content read-only without altering the current draft',async()=>{
 const base = '/receiving-drafts/' + id;
 const latest = { ...saved, revision: 2, updatedAt: '2026-10-19T00:00:00Z' };
 const fallback = api.get.getMockImplementation()!;
 api.get.mockImplementation((url, opts) => {
   if (url === base) return Promise.resolve(wrap(latest));
   if (url === base + '/history') return Promise.resolve(wrap([
     { revision: 2, createdAt: latest.updatedAt }, { revision: 1, createdAt: saved.updatedAt },
   ]));
   if (url === base + '/history/1') return Promise.resolve(wrap({ ...saved, payload: { ...payload, title: '歷史內容' } }));
   return fallback(url, opts);
 });
 mount(auth(), '/receiving?draft=' + id);
 await screen.findByDisplayValue('測試草稿');
 fireEvent.click(screen.getByRole('button', { name: '查看版本歷史' }));
 const history = within(screen.getByRole('region', { name: '私人草稿版本歷史' }));
 fireEvent.click(await history.findByRole('button', { name: '版本 1 · ' + saved.updatedAt }));
 await history.findByText('歷史版本 1，僅供核對，不會覆蓋目前草稿。');
 expect(history.getByText(/歷史內容/)).toBeDefined();
 expect(api.get).toHaveBeenCalledWith(base + '/history/1', { signal: expect.any(AbortSignal) });
 expect(screen.getByDisplayValue('測試草稿')).toBeDefined();
 expect(api.put).not.toHaveBeenCalled();
 expect(api.post).not.toHaveBeenCalled();
});
describe('historical receipt originals', () => {
 const base = '/receiving-drafts/' + id + '/history';
 const oldTitle = '第一版私人內容';
 const currentTitle = '第二版私人內容';
 const label = { name: '歷史版本收貨原圖' };
 const oldRequest = base + '/1/originals';
 const original = { id, mediaType: 'image/png', byteLength: 67, readyAt: '2026-10-18T00:00:00Z' };
 const olderVersion = () => screen.getByRole('button', { name: /^版本 1 · / });
 const newerVersion = () => screen.getByRole('button', { name: /^版本 2 · / });

 function fixtures() {
   const fallback = api.get.getMockImplementation()!;
   api.get.mockImplementation((url, opts) => {
     if (url === '/receiving-drafts/' + id || url === base + '/2')
       return Promise.resolve(wrap({ ...saved, revision: 2, payload: { ...payload, title: currentTitle } }));
     if (url === base + '/1') return Promise.resolve(wrap({ ...saved, payload: { ...payload, title: oldTitle } }));
     if (url === base) return Promise.resolve(wrap([{ revision: 2, createdAt: '2026-10-19T00:00:00Z' }, { revision: 1, createdAt: saved.updatedAt }]));
     if (url === oldRequest) return Promise.resolve(wrap([original]));
     if (url === base + '/2/originals') return Promise.resolve(wrap([]));
     return fallback(url, opts);
   });
 }

 async function openOlder(value = auth()) {
   fixtures();
   mount(value, '/receiving?draft=' + id);
   await screen.findByDisplayValue(currentTitle);
   fireEvent.click(screen.getByRole('button', { name: '查看版本歷史' }));
   fireEvent.click(await screen.findByRole('button', { name: /^版本 1 · / }));
 }

 it('shows version-scoped originals read-only even when the latest panel can upload', async () => {
   await openOlder();
   const history = within(await screen.findByRole('region', label));
   expect(history.getByRole('heading', { name: '歷史原圖 · v1' })).toBeDefined();
   expect(history.queryByLabelText('選擇 PNG 原圖')).toBeNull();
   expect(history.queryByRole('button', { name: '保存原圖' })).toBeNull();
   const latest = within(screen.getByRole('region', { name: '這個版本的收貨原圖' }));
   expect(latest.getByLabelText('選擇 PNG 原圖')).toBeDefined();
   fireEvent.click(history.getByRole('button', { name: '查詢已保存原圖' }));
   expect(await history.findByRole('button', { name: /下載原圖/ })).toBeDefined();
   expect(history.queryByRole('button', { name: '離線 OCR 核對' })).toBeNull();
   expect(api.get).toHaveBeenCalledWith(oldRequest, { signal: expect.any(AbortSignal) });
   fireEvent.click(latest.getByRole('button', { name: '查詢已保存原圖' }));
   expect(await latest.findByText('此版本沒有已保存原圖。')).toBeDefined();
   expect(screen.getByDisplayValue(currentTitle)).toBeDefined();
   expect(api.put).not.toHaveBeenCalled();
 });

 it('does not expose an attachment panel to an upload-only user or fetch originals in history', async () => {
   await openOlder({ ...auth(), hasPermission: perm => perm !== 'read:receipt_originals' });
   await screen.findByText('歷史版本 1，僅供核對，不會覆蓋目前草稿。');
   expect(screen.queryByRole('region', label)).toBeNull();
   expect(api.get.mock.calls.some(([path]) => path.endsWith('/originals'))).toBe(false);
 });

 it('aborts the old original list on fast selection change and discards it on reopening history', async () => {
   await openOlder();
   const fallback = api.get.getMockImplementation()!;
   let oldSignal!: AbortSignal;
   let finish!: () => void;
   api.get.mockImplementation((url, opts) => url === oldRequest ? new Promise(resolve => {
     oldSignal = opts.signal;
     finish = () => resolve(wrap([original]));
   }) : fallback(url, opts));
   const first = within(await screen.findByRole('region', label));
   fireEvent.click(first.getByRole('button', { name: '查詢已保存原圖' }));
   fireEvent.click(newerVersion());
   expect(oldSignal.aborted).toBe(true);
   expect(screen.queryByText(/第一版私人內容/)).toBeNull();
   const second = within(await screen.findByRole('region', label));
   expect(second.getByRole('heading', { name: '歷史原圖 · v2' })).toBeDefined();
   await act(async () => finish());
   expect(second.queryByRole('button', { name: /下載原圖/ })).toBeNull();
   fireEvent.click(second.getByRole('button', { name: '查詢已保存原圖' }));
   await second.findByText('此版本沒有已保存原圖。');
   fireEvent.click(screen.getByRole('button', { name: '收起版本歷史' }));
   fireEvent.click(screen.getByRole('button', { name: '查看版本歷史' }));
   await screen.findByRole('button', { name: /^版本 1 · / });
   expect(screen.queryByRole('region', label)).toBeNull();
 });

 it('aborts a stale historical version request without applying its late authorization error', async () => {
   fixtures();
   const fallback = api.get.getMockImplementation()!;
   let oldSignal!: AbortSignal;
   let rejectOld!: (e: unknown) => void;
   api.get.mockImplementation((url, opts) => url === base + '/1' ? new Promise((_resolve, reject) => {
     oldSignal = opts.signal;
     rejectOld = reject;
   }) : fallback(url, opts));
   mount(auth(), '/receiving?draft=' + id);
   await screen.findByDisplayValue(currentTitle);
   fireEvent.click(screen.getByRole('button', { name: '查看版本歷史' }));
   fireEvent.click(await screen.findByRole('button', { name: /^版本 1 · / }));
   fireEvent.click(newerVersion());
   expect(oldSignal.aborted).toBe(true);
   await screen.findByRole('heading', { name: '歷史原圖 · v2' });
   expect(screen.queryByRole('alert')).toBeNull();
   await act(async () => rejectOld({ response: { status: 403 } }));
   expect(screen.getByRole('heading', { name: '歷史原圖 · v2' })).toBeDefined();
   expect(screen.queryByText(/第一版私人內容/)).toBeNull();
   expect(screen.getByDisplayValue(currentTitle)).toBeDefined();
   expect(olderVersion()).toBeDefined();
   expect(screen.queryByRole('alert')).toBeNull();
 });

 it.each([401, 403])('clears loaded originals when a download returns %i', async status => {
   await openOlder();
   const panel = within(await screen.findByRole('region', label));
   fireEvent.click(panel.getByRole('button', { name: '查詢已保存原圖' }));
   const download = await panel.findByRole('button', { name: /下載原圖/ });
   api.get.mockRejectedValueOnce({ response: { status } });
   fireEvent.click(download);
   await screen.findByText('登入或權限已變更，已隱藏草稿。請重新登入後開啟。');
   expect(screen.queryByRole('region', label)).toBeNull();
   expect(screen.queryByRole('button', { name: /下載原圖/ })).toBeNull();
   expect(screen.queryByDisplayValue(currentTitle)).toBeNull();
 });
});
it('requires explicit discard for unsaved content and preserves saved server records',async()=>{
 mount(auth(),'/receiving?draft='+id);fireEvent.change(await screen.findByDisplayValue('測試草稿'),{target:{value:'尚未保存'}});fireEvent.click(screen.getByText('關閉本頁草稿'));expect(screen.getByRole('dialog')).toBeDefined();fireEvent.click(screen.getByText('繼續編輯'));expect(screen.getByDisplayValue('尚未保存')).toBeDefined();fireEvent.click(screen.getByText('關閉本頁草稿'));fireEvent.click(screen.getByText('確認放棄未保存內容'));await waitFor(()=>expect(screen.queryByDisplayValue('尚未保存')).toBeNull());expect(api.put).not.toHaveBeenCalled();expect(api.post).not.toHaveBeenCalled();
});
it.each(['new-','new-not-a-uuid','bad'])('handles invalid draft link %s without crashing or creating a draft',async value=>{mount(auth(),'/receiving?draft='+value);await screen.findByText('草稿連結格式無效，請回到清單重新選取。');expect(screen.queryByText('保存草稿')).toBeNull();expect(api.put).not.toHaveBeenCalled();fireEvent.click(screen.getByText('回到草稿清單'));await waitFor(()=>expect(screen.queryByText('草稿連結格式無效，請回到清單重新選取。')).toBeNull());});
it('blocks sidebar Link navigation and preserves changes after cancel',async()=>{mount(auth(),'/receiving?draft='+id);fireEvent.change(await screen.findByDisplayValue('測試草稿'),{target:{value:'保留我'}});fireEvent.click(screen.getByText('離開連結'));await screen.findByRole('dialog',{name:'離開草稿確認'});expect(screen.queryByText('其他頁')).toBeNull();fireEvent.click(screen.getByText('留在草稿'));expect(screen.getByDisplayValue('保留我')).toBeDefined();fireEvent.click(screen.getByText('離開連結'));fireEvent.click(screen.getByText('放棄未保存變更並離開'));await screen.findByText('其他頁');});
it('blocks history Back and search-parameter replacement until explicit discard',async()=>{const {router}=mount(auth(),'/receiving?draft='+id);fireEvent.change(await screen.findByDisplayValue('測試草稿'),{target:{value:'不可消失'}});await router.navigate(-1);await screen.findByRole('dialog',{name:'離開草稿確認'});expect(screen.getByDisplayValue('不可消失')).toBeDefined();fireEvent.click(screen.getByText('留在草稿'));await router.navigate('/receiving?draft=new-22222222-2222-4222-8222-222222222222');await screen.findByRole('dialog',{name:'離開草稿確認'});expect(screen.getByDisplayValue('不可消失')).toBeDefined();fireEvent.click(screen.getByText('留在草稿'));});
it('shows saving beside the disabled single action until the write settles', async () => {
  let finishSave!: () => void;
  api.put.mockImplementation(() => new Promise(resolve => {
    finishSave = () => resolve(wrap({...saved, revision: 2, payload: {...payload, title: '保存中測試'}}));
  }));
  mount(auth(), '/receiving?draft=' + id);
  fireEvent.change(await screen.findByDisplayValue('測試草稿'), {target: {value: '保存中測試'}});
  const panel = screen.getByRole('region', {name: '草稿保存'});
  const submit = within(panel).getByRole('button', {name: '保存草稿'}) as HTMLButtonElement;
  fireEvent.click(submit);
  expect(within(panel).getByText('伺服器版本 1 · 保存中')).toBeDefined();
  expect(submit.disabled).toBe(true);
  expect(within(panel).queryByRole('button', {name: '查回保存結果'})).toBeNull();
  fireEvent.click(submit);
  expect(api.put).toHaveBeenCalledTimes(1);
  finishSave();
  await within(panel).findByText('伺服器版本 2 · 已保存');
  expect(api.post).not.toHaveBeenCalled();
});
it('does not allow abandoning a pending or uncertain write via SPA navigation',async()=>{let reject!:(e:unknown)=>void;api.put.mockImplementation(()=>new Promise((_resolve,fail)=>{reject=fail;}));mount(auth(),'/receiving?draft='+id);fireEvent.change(await screen.findByDisplayValue('測試草稿'),{target:{value:'寫入中'}});fireEvent.click(screen.getByText('保存草稿'));fireEvent.click(screen.getByText('離開連結'));await screen.findByRole('dialog',{name:'離開草稿確認'});expect((screen.getByText('放棄未保存變更並離開') as HTMLButtonElement).disabled).toBe(true);reject(new Error('lost'));await screen.findByText('查回保存結果');expect((screen.getByText('放棄未保存變更並離開') as HTMLButtonElement).disabled).toBe(true);fireEvent.click(screen.getByText('留在草稿'));expect(screen.getByDisplayValue('寫入中')).toBeDefined();expect(api.put).toHaveBeenCalledTimes(1);});
it('refreshes confirmed saved summaries so create-save-close-reopen works without browser reload',async()=>{
 let stored:typeof saved|undefined;
 api.get.mockImplementation((url:string)=>Promise.resolve(wrap(url==='/inventory/products'?emptyProducts:url==='/receiving-drafts'?{tenantId:'tenant-a',ownerId:'actor-a',data:stored?[{id:stored.id,title:stored.payload.title,revision:stored.revision,updatedAt:stored.updatedAt}]:[],total:stored?1:0,page:1,limit:50}:stored)));
 api.put.mockImplementation((url:string,body:{payload:typeof payload})=>{stored={...saved,id:url.split('/').pop()!,payload:body.payload};return Promise.resolve(wrap(stored));});
 const {router}=mount();
 const fresh=screen.getByRole('button',{name:'新增私人草稿'});
 await waitFor(()=>expect((fresh as HTMLButtonElement).disabled).toBe(false));
 fireEvent.click(fresh);
 fireEvent.change(await screen.findByLabelText('草稿名稱'),{target:{value:'可重開草稿'}});
 await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'保存草稿'}));});
 const summary=await screen.findByRole('button',{name:'可重開草稿 · v1'});
 const close=screen.getByRole('button',{name:'關閉本頁草稿'});
 await waitFor(()=>expect((close as HTMLButtonElement).disabled).toBe(false));
 await act(async()=>{fireEvent.click(close);});
 // A listed draft can be present before it is ready to receive a click.
 // Require the closed route and the actionable control, not another timer.
 await waitFor(()=>{
   expect(router.state.location.search).toBe('');
   expect(screen.queryByLabelText('草稿名稱')).toBeNull();
   expect((summary as HTMLButtonElement).disabled).toBe(false);
 });
 await act(async()=>{fireEvent.click(summary);});
 await screen.findByDisplayValue('可重開草稿');
 expect(stored).toBeDefined();
 expect(router.state.location.search).toBe('?draft='+stored!.id);
 expect(api.get).toHaveBeenCalledWith('/receiving-drafts/'+stored!.id,expect.anything());
 expect(api.put).toHaveBeenCalledTimes(1);
 expect(api.post).not.toHaveBeenCalled();
});
it('normalizes a new draft URL after unknown save recovery so reload opens the committed record',async()=>{
 let stored:typeof saved|undefined;
 api.get.mockImplementation((url:string)=>Promise.resolve(wrap(url==='/inventory/products'?emptyProducts:url==='/receiving-drafts'?{tenantId:'tenant-a',ownerId:'actor-a',data:[],total:0,page:1,limit:50}:stored)));
 api.put.mockImplementation((url:string,body:{payload:typeof payload})=>{stored={...saved,id:url.split('/').pop()!,payload:body.payload};return Promise.reject(new Error('lost'));});
 const current=mount();await waitFor(()=>expect((screen.getByText('新增私人草稿') as HTMLButtonElement).disabled).toBe(false));fireEvent.click(screen.getByText('新增私人草稿'));fireEvent.change(await screen.findByLabelText('草稿名稱'),{target:{value:'保存失回應'}});fireEvent.click(screen.getByText('保存草稿'));fireEvent.click(await screen.findByText('查回保存結果'));await screen.findByText('查回內容與本次草稿完全一致，已確認保存，沒有再次送出。');await waitFor(()=>expect(current.router.state.location.search).toBe('?draft='+stored!.id));const url='/receiving'+current.router.state.location.search;current.unmount();mount(auth(),url);await screen.findByDisplayValue('保存失回應');expect(api.put).toHaveBeenCalledTimes(1);
});
it('reopens the original new-draft link by its server ID after a committed response was lost', async () => {
  const { router } = mount(auth(), '/receiving?draft=new-' + id);
  await screen.findByDisplayValue(saved.payload.title);
  expect(router.state.location.search).toBe('?draft=' + id);
  expect(api.get).toHaveBeenCalledWith('/receiving-drafts/' + id, expect.anything());
  expect(api.put).not.toHaveBeenCalled();
  expect((screen.getByRole('button', { name: '保存草稿' }) as HTMLButtonElement).disabled).toBe(true);
});
it('offers readback retry when the original link cannot yet be resolved', async () => {
  const handleGet = api.get.getMockImplementation()!;
  api.get.mockImplementation((url, ...args) => url === '/receiving-drafts/' + id
    ? Promise.reject({ response: { status: 404 } }) : handleGet(url, ...args));
  mount(auth(), '/receiving?draft=new-' + id);
  const retry = await screen.findByRole('button', { name: '重試開啟草稿' });
  await screen.findByText('草稿讀取失敗，請重試或回到清單；沒有建立替代草稿。');
  expect(screen.queryByLabelText('草稿名稱')).toBeNull();
  api.get.mockImplementation(handleGet);
  fireEvent.click(retry);
  await screen.findByDisplayValue(saved.payload.title);
  expect(api.put).not.toHaveBeenCalled();
});
