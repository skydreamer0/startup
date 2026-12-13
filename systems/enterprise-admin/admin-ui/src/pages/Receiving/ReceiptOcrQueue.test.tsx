import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Binding } from '../../domain/receiptOcrReview';
import ReceiptOcrReview from './ReceiptOcrReview';

const api=vi.hoisted(()=>({get:vi.fn(),post:vi.fn(),delete:vi.fn()}));
vi.mock('../../api/client',()=>({default:api}));
const binding:Binding={schema:'receipt-original-binding/v1',assetId:'15485186-dfc1-466c-a45b-f98001323795',
  draftId:'15485186-dfc1-466c-a45b-f98001323796',revision:2,sha256:'1'.repeat(64)};
const base='/receiving-drafts/'+binding.draftId+'/history/2/originals/'+binding.assetId+'/ocr';
const id='11111111-1111-4111-8111-111111111111';
const nextId='22222222-2222-4222-8222-222222222222';
const wrap=(data:unknown)=>({status:200,data:{success:true,data}});
const job=(state:string,key=id)=>({id:key,state,fence:1,lastError:null});
const state=(value:string,key=id)=>wrap({enabled:true,job:job(value,key)});
const lot={literal:'00O1',page:1,confidence:1,bbox:{x:0.1,y:0.1,width:0.1,height:0.1}};
const proposal={schema:'receipt-ocr-review/v1',binding,engine:'apple-vision',engineRevision:3,reviewRequired:true,
  coordinates:'oriented-top-left-normalized',fields:{productCode:[],productName:[],lot:[lot],expiry:[],quantity:[],unit:[]}};
const click=async (name:string)=>fireEvent.click(await screen.findByRole('button',{name}));
function mount(reauthorize=vi.fn(async (_signal:AbortSignal)=>{})) {
  return render(<ReceiptOcrReview binding={binding} blob={new Blob(['synthetic'])} onClose={()=>{}} reauthorize={reauthorize}/>);
}
beforeEach(()=>{
  vi.resetAllMocks();
  vi.stubGlobal('URL',class extends URL {
    static createObjectURL=()=> 'blob:synthetic';
    static revokeObjectURL=()=>{};
  });
});
afterEach(()=>{cleanup();vi.unstubAllGlobals();});

it('never schedules on open or query and keeps disabled, unknown and empty states separate',async()=>{
  api.get.mockResolvedValueOnce(wrap({enabled:false,job:null})).mockResolvedValueOnce(state('BAD'))
    .mockResolvedValueOnce(wrap({enabled:true,job:null}));
  mount();
  expect(api.get).not.toHaveBeenCalled();
  await click('查詢主機辨識進度');
  await screen.findByText(/主機尚未開放/);
  expect(screen.queryByText('送出離線辨識')).toBeNull();
  await click('查詢主機辨識進度');
  await screen.findByRole('alert');
  expect(screen.queryByText('送出離線辨識')).toBeNull();
  await click('查詢主機辨識進度');
  await screen.findByText('送出離線辨識');
  expect(api.post).not.toHaveBeenCalled();
});

it('rechecks before retry after a lost response, cancels the exact job and sends its predecessor only on manual redrive',async()=>{
  api.get.mockResolvedValueOnce(wrap({enabled:true,job:null})).mockResolvedValueOnce(state('RUNNING'))
    .mockResolvedValueOnce(state('CANCELLING')).mockResolvedValueOnce(state('CANCELLED')).mockResolvedValueOnce(state('READY',nextId));
  api.post.mockRejectedValueOnce(new Error('lost response')).mockResolvedValueOnce(wrap(job('READY',nextId)));
  api.delete.mockResolvedValueOnce(wrap(job('CANCELLING')));
  mount();
  await click('查詢主機辨識進度');
  await click('送出離線辨識');
  await screen.findByRole('alert');
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post.mock.calls[0].slice(0,2)).toEqual([base,{sha256:binding.sha256,predecessor:null}]);
  expect(screen.queryByText('送出離線辨識')).toBeNull();
  await click('查詢主機辨識進度');
  await click('取消這次辨識');
  await screen.findByText(/正在停止/);
  expect(api.delete.mock.calls[0][0]).toBe(base+'/'+id);
  expect(screen.queryByText('重新排入辨識')).toBeNull();
  await click('查詢主機辨識進度');
  await click('重新排入辨識');
  await screen.findByText(/已排隊/);
  expect(api.post.mock.calls[1].slice(0,2)).toEqual([base,{sha256:binding.sha256,predecessor:id}]);
});

it('requires an explicit open, same-source validation and reauthorization before rendering unsigned suggestions',async()=>{
  const authorize=vi.fn(async (_signal:AbortSignal)=>{});
  api.get.mockResolvedValueOnce(state('DONE')).mockResolvedValueOnce(wrap({...proposal,binding:{...binding,revision:1}}))
    .mockResolvedValueOnce(state('DONE')).mockResolvedValueOnce(wrap(proposal));
  mount(authorize);
  await click('查詢主機辨識進度');
  await screen.findByText(/建議已備妥/);
  expect(screen.queryByLabelText('批號人工核對值')).toBeNull();
  await click('開啟建議並人工核對');
  await screen.findByRole('alert');
  expect(screen.queryByLabelText('批號人工核對值')).toBeNull();
  await click('查詢主機辨識進度');
  await click('開啟建議並人工核對');
  const field=await screen.findByLabelText('批號人工核對值') as HTMLInputElement;
  expect(field.value).toBe('');
  expect(screen.getByText(/已逐欄核對 0\/6/)).toBeDefined();
  expect(authorize).toHaveBeenCalledTimes(4);
  fireEvent.change(field,{target:{value:'Manual-O01'}});
  expect(screen.queryByText('查詢主機辨識進度')).toBeNull();
  expect(field.value).toBe('Manual-O01');
  expect(api.post).not.toHaveBeenCalled();
});

it('aborts a delayed read when the review closes and does not open a second proposal after repeated input',async()=>{
  let done!:()=>void;
  api.get.mockResolvedValueOnce(state('DONE')).mockImplementationOnce(()=>new Promise(resolve=>{done=()=>resolve(wrap(proposal));}));
  const authorize=vi.fn(async (_signal:AbortSignal)=>{});
  const view=mount(authorize);
  await click('查詢主機辨識進度');
  const button=await screen.findByRole('button',{name:'開啟建議並人工核對'});
  fireEvent.click(button);fireEvent.click(button);
  await waitFor(()=>expect(api.get).toHaveBeenCalledTimes(2));
  const signal=api.get.mock.calls[1][1].signal;
  view.unmount();
  expect(signal.aborted).toBe(true);
  await act(async()=>done());
  expect(authorize).toHaveBeenCalledTimes(1);
});

it.each([
  { ...state('READY'), status:202 },
  { status:200,data:{...state('READY').data,error:{code:'STALE'}} },
  wrap({enabled:true,job:{...job('DONE'),lastError:'LEASE_EXPIRED'}}),
  wrap({enabled:true,job:{...job('RUNNING'),fence:0}}),
  wrap({enabled:true,job:{...job('READY'),ownerId:'unexpected'}}),
])('treats incomplete, contradictory and private job data as unknown', async response=>{
  api.get.mockResolvedValueOnce(response);
  mount();
  await click('查詢主機辨識進度');
  await screen.findByRole('alert');
  expect(screen.queryByText('送出離線辨識')).toBeNull();
  expect(api.post).not.toHaveBeenCalled();
  expect(api.delete).not.toHaveBeenCalled();
});

it('does not confirm a cancellation for another job or retry the write',async()=>{
  api.get.mockResolvedValueOnce(state('RUNNING'));
  api.delete.mockResolvedValueOnce(wrap(job('CANCELLED',nextId)));
  mount();
  await click('查詢主機辨識進度');
  await click('取消這次辨識');
  await screen.findByRole('alert');
  expect(api.delete).toHaveBeenCalledTimes(1);
  expect(api.delete.mock.calls[0][1]._retry).toBe(true);
  expect(api.get).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('重新排入辨識')).toBeNull();
});

it.each([
  ['CANCELLING', 'DONE', 2], ['CANCELLED', 'READY', 2], ['CANCELLED', 'CANCELLING', 2],
  ['CANCELLING', 'CANCELLED', 1], ['CANCELLING', 'CANCELLED', 3],
] as const)('rejects a contradictory cancellation %s followed by %s at fence %i', async (receipt, observed, fence)=>{
  api.get.mockResolvedValueOnce(state('RUNNING'))
    .mockResolvedValueOnce(wrap({ enabled:true, job:{ ...job(observed), fence } }));
  api.delete.mockResolvedValueOnce(wrap({ ...job(receipt), fence:2 }));
  mount();
  await click('查詢主機辨識進度');
  await click('取消這次辨識');
  await screen.findByRole('alert');
  expect(api.delete).toHaveBeenCalledTimes(1);
  expect(api.get).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('開啟建議並人工核對')).toBeNull();
  expect(screen.queryByText('重新排入辨識')).toBeNull();
  expect(api.post).not.toHaveBeenCalled();
});

const attempt=(state:string,fence:number,key=id)=>({...job(state,key),fence});
const observed=(state:string,fence:number,key=id)=>wrap({enabled:true,job:attempt(state,fence,key)});

async function expectUnconfirmed(reads:number) {
  await waitFor(()=>{
    expect(api.get).toHaveBeenCalledTimes(reads);
    expect(screen.getByRole('alert').textContent).toContain('未確認辨識狀態');
    expect((screen.getByRole('button',{name:'查詢主機辨識進度'}) as HTMLButtonElement).disabled).toBe(false);
  });
  expect(screen.queryByText('開啟建議並人工核對')).toBeNull();
  expect(screen.queryByText('送出離線辨識')).toBeNull();
  expect(screen.queryByText('重新排入辨識')).toBeNull();
  expect(screen.queryByText('取消這次辨識')).toBeNull();
  expect(screen.queryByLabelText('批號人工核對值')).toBeNull();
}

it.each([
  ['CANCELLING',1], ['CANCELLING',2], ['CANCELLING',3],
  ['CANCELLED',1], ['CANCELLED',2], ['CANCELLED',3],
] as const)('remembers %s after a lost status read and rejects the same job DONE at fence %i',async(receipt,fence)=>{
  api.get.mockResolvedValueOnce(observed('RUNNING',2))
    .mockRejectedValueOnce(new Error('status unavailable'))
    .mockResolvedValueOnce(observed('DONE',fence))
    .mockResolvedValueOnce(observed('CANCELLED',2));
  api.delete.mockResolvedValueOnce(wrap(attempt(receipt,2)));
  const authorize=vi.fn(async (_signal:AbortSignal)=>{});
  mount(authorize);
  await click('查詢主機辨識進度');
  await click('取消這次辨識');
  await expectUnconfirmed(2);
  await click('查詢主機辨識進度');
  await expectUnconfirmed(3);
  expect(api.get.mock.calls.map(([path])=>path)).toEqual([base,base,base]);
  expect(api.delete).toHaveBeenCalledTimes(1);
  expect(api.delete.mock.calls[0][0]).toBe(base+'/'+id);
  expect(api.delete.mock.calls[0][1]._retry).toBe(true);
  expect(api.post).not.toHaveBeenCalled();
  await click('查詢主機辨識進度');
  await screen.findByText(/已取消辨識/);
  await screen.findByRole('button',{name:'重新排入辨識'});
  expect(authorize).toHaveBeenCalledTimes(4);
  expect(api.get).toHaveBeenCalledTimes(4);
  expect(api.delete).toHaveBeenCalledTimes(1);
  expect(api.post).not.toHaveBeenCalled();
});

it.each(['CANCELLING','CANCELLED'])('keeps %s through a hidden tab and foreground reauthorization',async(ack)=>{
  const visibility=vi.spyOn(document,'visibilityState','get').mockReturnValue('visible');
  try {
    const authorize=vi.fn(async (_signal:AbortSignal)=>{});
    api.get.mockResolvedValueOnce(observed('RUNNING',2))
      .mockResolvedValueOnce(observed(ack,2))
      .mockResolvedValueOnce(observed('DONE',1))
      .mockResolvedValueOnce(observed('CANCELLED',2))
      .mockResolvedValueOnce(observed('DONE',1,nextId));
    api.delete.mockResolvedValueOnce(wrap(attempt(ack,2)));
    mount(authorize);
    await click('查詢主機辨識進度');
    await click('取消這次辨識');
    await screen.findByText(ack==='CANCELLING'?/正在停止辨識/:/已取消辨識/);
    visibility.mockReturnValue('hidden');
    fireEvent(document,new Event('visibilitychange'));
    await screen.findByText(/暫不顯示核對內容/);
    expect(screen.queryByRole('group',{name:'主機離線辨識'})).toBeNull();
    visibility.mockReturnValue('visible');
    fireEvent(document,new Event('visibilitychange'));
    await screen.findByRole('group',{name:'主機離線辨識'});
    expect(authorize).toHaveBeenCalledTimes(3);
    await click('查詢主機辨識進度');
    await expectUnconfirmed(3);
    await click('查詢主機辨識進度');
    await screen.findByText(/已取消辨識/);
    await click('查詢主機辨識進度');
    await screen.findByRole('button',{name:'開啟建議並人工核對'});
    expect(api.get.mock.calls.map(([path])=>path)).toEqual(Array(5).fill(base));
    expect(api.post).not.toHaveBeenCalled();
    expect(api.delete).toHaveBeenCalledTimes(1);
  } finally { visibility.mockRestore(); }
});

it('keeps a confirmed cancellation across a missing job and a manual successor, and opens only for human review',async()=>{
  const apply=vi.fn(),authorize=vi.fn(async (_signal:AbortSignal)=>{});
  api.get.mockResolvedValueOnce(observed('RUNNING',2))
    .mockResolvedValueOnce(observed('CANCELLED',2))
    .mockResolvedValueOnce(wrap({enabled:true,job:null}))
    .mockResolvedValueOnce(observed('CANCELLING',2))
    .mockResolvedValueOnce(observed('CANCELLED',2))
    .mockResolvedValueOnce(observed('READY',0,nextId))
    .mockResolvedValueOnce(observed('DONE',2))
    .mockResolvedValueOnce(observed('DONE',1,nextId))
    .mockResolvedValueOnce(wrap(proposal));
  api.delete.mockResolvedValueOnce(wrap(attempt('CANCELLING',2)));
  api.post.mockResolvedValueOnce(wrap(attempt('READY',0,nextId)));
  render(<ReceiptOcrReview binding={binding} blob={new Blob(['synthetic'])} onClose={()=>{}}
    reauthorize={authorize} handoff={{lines:[],apply}}/>);
  await click('查詢主機辨識進度');
  await click('取消這次辨識');
  await screen.findByText(/已取消辨識/);
  await click('查詢主機辨識進度');
  await expectUnconfirmed(3);
  await click('查詢主機辨識進度');
  await expectUnconfirmed(4);
  await click('查詢主機辨識進度');
  await screen.findByText(/已取消辨識/);
  expect(api.post).not.toHaveBeenCalled();
  await click('重新排入辨識');
  await screen.findByText(/已排隊/);
  expect(api.post.mock.calls[0].slice(0,2)).toEqual([base,{sha256:binding.sha256,predecessor:id}]);
  expect(api.post.mock.calls[0][2]._retry).toBe(true);
  await click('查詢主機辨識進度');
  await expectUnconfirmed(7);
  await click('查詢主機辨識進度');
  await screen.findByText(/建議已備妥/);
  expect(api.get.mock.calls.map(([path])=>path)).toEqual(Array(8).fill(base));
  expect(screen.queryByLabelText('批號人工核對值')).toBeNull();
  await click('開啟建議並人工核對');
  await screen.findByText(/已逐欄核對 0\/6/);
  expect((screen.getByLabelText('批號人工核對值') as HTMLInputElement).value).toBe('');
  expect((screen.getByRole('button',{name:'將已核對值帶入草稿（不保存）'}) as HTMLButtonElement).disabled).toBe(true);
  expect(api.get).toHaveBeenCalledTimes(9);
  expect(api.get.mock.calls[8][0]).toBe(base+'/'+nextId+'/proposal');
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.delete).toHaveBeenCalledTimes(1);
  expect(authorize).toHaveBeenCalledTimes(9);
  expect(apply).not.toHaveBeenCalled();
});

it('does not accept a cancellation for an older attempt of the same job',async()=>{
  api.get.mockResolvedValueOnce(wrap({ enabled:true, job:{ ...job('RUNNING'), fence:2 } }));
  api.delete.mockResolvedValueOnce(wrap(job('CANCELLED')));
  mount();
  await click('查詢主機辨識進度');
  await click('取消這次辨識');
  await screen.findByRole('alert');
  expect(api.get).toHaveBeenCalledTimes(1);
  expect(api.delete).toHaveBeenCalledTimes(1);
  expect(api.post).not.toHaveBeenCalled();
});
