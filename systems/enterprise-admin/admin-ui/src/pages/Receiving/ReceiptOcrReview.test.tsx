import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import type {Binding} from '../../domain/receiptOcrReview';
import {addLine,createDraft} from '../../domain/receiptDraft';
import ReceiptOcrReview from './ReceiptOcrReview';

// Only substitute a vetted synthetic test identity; use the production validator.
const id=vi.hoisted(()=>({engine:'rapidocr',engineVersion:'0.0-fixture',modelManifestSha256:'d'.repeat(64)} as const));
vi.mock('../../domain/receiptOcrReview',async original=>{
  const real=await original<typeof import('../../domain/receiptOcrReview')>();
  return {...real,readReviewFile:(text:string,binding:Binding)=>real.readReviewFile(text,binding,[id])};
});
const binding:Binding={schema:'receipt-original-binding/v1',assetId:'11111111-1111-4111-8111-111111111111',draftId:'22222222-2222-4222-8222-222222222222',revision:3,sha256:'a'.repeat(64)};
const row=(y:number,lot:string)=>{
  const bbox={x:.1,y,width:.7,height:.08};
  return {bbox,fields:{productCode:[{literal:'synthetic item',page:1,confidence:.1,bbox}],productName:[],lot:[{literal:lot,page:1,confidence:0,bbox}],expiry:[],quantity:[],unit:[]}};
};
const report={schema:'receipt-ocr-review/v2',binding,coordinates:'oriented-top-left-normalized',engineIdentity:id,reviewRequired:true,rows:[row(.2,'O0I1'),row(.5,'00I1')]};
const input=()=>screen.getByLabelText('選擇本機 OCR 建議檔');
function selectFile(fileRead:()=>Promise<string>){fireEvent.change(input(),{target:{files:[{size:1000,text:fileRead}]}});}
function open(reauthorize:(signal:AbortSignal)=>Promise<void>=async()=>{}){
  const apply=vi.fn(),onClose=vi.fn();
  const view=render(<ReceiptOcrReview binding={binding} blob={new Blob(['mock'])} onClose={onClose}
    handoff={{lines:addLine(createDraft('synthetic'),0,'draft-line').lines,apply}} reauthorize={reauthorize}/>);
  return {view,apply,onClose};
}
beforeEach(()=>{
  Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
  vi.stubGlobal('URL',Object.assign(class extends URL {},{createObjectURL:()=> 'blob:synthetic',revokeObjectURL:()=>{}}));
});
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it('requires a source row, clears selections on row change, and transfers only explicitly reviewed notes',async()=>{
  const {apply}=open();selectFile(async()=>JSON.stringify(report));
  const chooser=await screen.findByRole('combobox',{name:'原圖商品列'});
  expect(screen.queryByLabelText('批號人工核對值')).toBeNull();
  fireEvent.change(chooser,{target:{value:'0'}});
  fireEvent.click(screen.getByText('看原圖位置：O0I1'));
  expect((screen.getByLabelText('批號人工核對值') as HTMLInputElement).value).toBe('');
  fireEvent.change(screen.getByLabelText('批號人工核對值'),{target:{value:'前列人工值'}});
  fireEvent.change(chooser,{target:{value:'1'}});
  expect(screen.queryByText('看原圖位置：O0I1')).toBeNull();
  expect((screen.getByLabelText('批號人工核對值') as HTMLInputElement).value).toBe('');
  fireEvent.change(screen.getByLabelText('批號人工核對值'),{target:{value:'人工批號'}});
  for(const check of screen.getAllByRole('checkbox')){
    fireEvent.click(check);await waitFor(()=>expect((check as HTMLInputElement).checked).toBe(true));
  }
  fireEvent.change(screen.getByLabelText('目標草稿行'),{target:{value:'draft-line'}});
  expect(apply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('將已核對值帶入草稿（不保存）'));
  await waitFor(()=>expect(apply).toHaveBeenCalledOnce());
  expect(apply.mock.calls[0][2]).toEqual({lot:'人工批號'});
  expect(apply.mock.calls[0][4]).toEqual(report.rows[1].bbox);
});
it('rechecks current access after reading a file and hides candidates if access is revoked',async()=>{
  const {apply}=open(async()=>{throw new Error('forbidden');});
  selectFile(async()=>JSON.stringify(report));
  await screen.findByText('重新確認原圖與草稿版本中，暫不顯示核對內容。');
  expect(screen.queryByLabelText('原圖商品列')).toBeNull();expect(apply).not.toHaveBeenCalled();
});
it('closing a review cancels a late file read before permission, proposal or handoff can commit',async()=>{
  const auth=vi.fn(async()=>{});const {view,apply}=open(auth);
  let resolve!:(text:string)=>void;selectFile(()=>new Promise(r=>resolve=r));view.unmount();
  await act(async()=>resolve(JSON.stringify(report)));
  expect(auth).not.toHaveBeenCalled();expect(apply).not.toHaveBeenCalled();
});
