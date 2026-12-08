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

import {readReviewFile,type EngineIdentity} from './receiptOcrReview';
const engine={engine:'rapidocr',engineVersion:'0.0-fixture',modelManifestSha256:'a'.repeat(64)} as const;
const row={bbox:{x:0,y:.05,width:1,height:.2},fields:{...data.fields,productCode:[obs]}};
const second= {bbox:{x:0,y:.65,width:1,height:.2},fields:{...data.fields,productCode:[{...obs,bbox:{...obs.bbox,y:.7}}],lot:[{...obs,bbox:{...obs.bbox,y:.7},literal:'L2'}]}};
const v2={schema:'receipt-ocr-review/v2',engineIdentity:engine,binding,coordinates:data.coordinates,reviewRequired:true,rows:[row,second]};
const read=(v:unknown,list:readonly EngineIdentity[]=[engine])=>readReviewFile(JSON.stringify(v),binding,list);
describe('v2 file import: bounded, pinned, row scoped, literal only',()=>{
  it('denies all unapproved engines by default; a claim is not its own trust anchor',()=>{
    expect(()=>readReviewFile(JSON.stringify(v2),binding)).toThrow();
    for(const id of [{...engine,engineVersion:'0.1-fixture'},{...engine,modelManifestSha256:'b'.repeat(64)},{...engine,engine:'paddleocr'},{...engine,approved:true}]){
      expect(()=>read({...v2,engineIdentity:id})).toThrow();
    }
    expect(()=>read({...v2,trusted:[engine]})).toThrow();
    expect(()=>read({...v2,engineIdentity:{...engine,modelManifestSha256:'x'}},[{...engine,modelManifestSha256:'x'}])).toThrow();
    expect(read(data)).toEqual(data);
    expect(()=>readProposal(JSON.stringify(v2),binding)).toThrow();
  });
  it('preserves row-scoped conflicting, low-confidence and missing candidates; no preselection',()=>{
    const weak={...obs,confidence:0};
    const candidate={...v2,rows:[{...row,fields:{...row.fields,lot:[weak,obs]}},second]};
    expect(read(candidate)).toEqual(candidate);
    for(const name of ['rapidocr','tesseract','paddleocr','apple-vision'] as const){
      expect(read({...v2,engineIdentity:{...engine,engine:name}},[{...engine,engine:name}])).toBeTruthy();
    }
  });
  it('refuses overlaps, wrong row, stale binding, incorrect digest, excessive observations and flattened multirow',()=>{
    for(const bad of [
      {...v2,rows:[{...row,fields:{...row.fields,lot:[],productCode:[]}}]},
      {...v2,rows:[{bbox:{x:0,y:0,width:1,height:1},fields:{...row.fields,lot:second.fields.lot}}]},
      {...v2,rows:[second,row]}, {...v2,rows:[row,row]}, {...v2,rows:[{...row,fields:second.fields}]},
      {...v2,rows:[{...row,bbox:{...row.bbox,width:-1}}]}, {...v2,fields:data.fields}, {...v2,binding:{...binding,revision:1}},
      {...v2,binding:{...binding,sha256:'0'.repeat(64)}}, {...v2,reviewRequired:false}, {...v2,coordinates:'deskewed'},
      {...v2,rows:[{...row,fields:{...row.fields,lot:Array(120).fill(obs)}},second]},
    ])expect(()=>read(bad)).toThrow();
  });
});
