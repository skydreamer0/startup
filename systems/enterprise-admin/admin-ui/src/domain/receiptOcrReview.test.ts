import {describe,it,expect} from 'vitest';
import {readProposal,type Binding} from './receiptOcrReview';
const binding:Binding={schema:'receipt-original-binding/v1',assetId:'15485186-dfc1-466c-a45b-f98001323795',draftId:'15485186-dfc1-466c-a45b-f98001323796',revision:2,sha256:'1'.repeat(64)};
const obs={literal:'00O1',page:1,confidence:1,bbox:{x:0.1,y:0.1,width:0.1,height:0.1}};
const data={schema:'receipt-ocr-review/v1',binding,engine:'apple-vision',engineRevision:3,reviewRequired:true,coordinates:'oriented-top-left-normalized',
fields:{productCode:[],productName:[],lot:[obs,{...obs,literal:'OO01'}],expiry:[],quantity:[],unit:[]}};
describe('local OCR proposals',()=>{
  it('retains different literal candidates, including confident OCR, without choosing or filling missing fields',()=>{
    const v=readProposal(JSON.stringify(data),binding);expect(v.fields.lot.map(x=>x.literal)).toEqual(['00O1','OO01']);expect(v.reviewRequired).toBe(true);expect(v.fields.unit).toEqual([]);
  });
  it('requires exact draft/version/asset/hash even for same bytes',()=>{
    for(const diff of [{draftId:binding.assetId},{revision:1},{assetId:binding.draftId},{sha256:'a'.repeat(64)}])expect(()=>readProposal(JSON.stringify(data),{...binding,...diff})).toThrow();
  });
  it('rejects oversize/external coordinates, unwitnessed pages, wrong engine and attempts to set approved state',()=>{
    for(const bad of [{...data,engineRevision:1},{...data,reviewRequired:false},{...data,command:'post'},
      {...data,fields:{...data.fields,lot:[{...obs,literal:'SYN\u0001THETIC'}]}},
      {...data,fields:{...data.fields,lot:[{...obs,page:2}]}},{...data,fields:{...data.fields,lot:[{...obs,bbox:{...obs.bbox,x:.99}}]}},
      {...data,fields:{...data.fields,lot:Array.from({length:121},()=>obs)}}])expect(()=>readProposal(JSON.stringify(bad),binding)).toThrow();
  });
});
