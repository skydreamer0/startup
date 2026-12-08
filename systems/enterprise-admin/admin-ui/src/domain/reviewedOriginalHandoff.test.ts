import {describe,it,expect} from 'vitest';
import {reviewedDraftPatch} from './reviewedOriginalHandoff';
import {fieldKeys,type Binding} from './receiptOcrReview';
import {addLine,createDraft} from './receiptDraft';
const row=addLine(createDraft('synthetic'),0,'R').lines[0];
const binding:Binding={schema:'receipt-original-binding/v1',draftId:'synthetic',assetId:'A',revision:2,sha256:'a'.repeat(64)};
const all=Object.fromEntries(fieldKeys.map(k=>[k,true]));
const notes={lot:'O0-01',quantity:'10',expiry:'2028-02-29',unit:'box',productName:'test',productCode:'id'};
describe('offline OCR confirmation to a draft line',()=>{
  it('includes only explicit human fields and provenance, never article, unit, physical count or review',()=>{
    expect(reviewedDraftPatch(row,binding,notes,all)).toEqual({batchNumber:'O0-01',expiryDate:'2028-02-29',orderedQuantity:'10',sourceReference:'ocr:A:v2:'+binding.sha256});
    expect(row.fields.batchNumber).toBe('');
  });
  it('refuses unconfirmed, conflicting, reviewed and partial source handoffs',()=>{
    for(const field of fieldKeys)expect(()=>reviewedDraftPatch(row,binding,notes,{...all,[field]:false})).toThrow();
    for(const patch of [{batchNumber:'00-01'},{sourceReference:'prior document'}])expect(()=>reviewedDraftPatch({...row,fields:{...row.fields,...patch}},binding,notes,all)).toThrow();
    expect(()=>reviewedDraftPatch({...row,review:{actorId:'A',reviewedAtRevision:1}},binding,notes,all)).toThrow();
    for(const bad of [{expiry:'2027-02-29'},{quantity:'10 boxes'},{lot:'X\nY'},{}])expect(()=>reviewedDraftPatch(row,binding,bad,all)).toThrow();
  });
});

it('keeps the selected v2 original ROI without changing v1 references or writing physical quantity',()=>{
  const box={x:.12,y:.3,width:.7,height:.03};
  const patch=reviewedDraftPatch(row,binding,notes,all,box);
  expect(patch.sourceReference).toBe('ocr:A:v2:'+binding.sha256+':r1@120000,300000,700000,30000');
  expect(patch.quantity).toBeUndefined();expect(patch.productId).toBeUndefined();
  expect(()=>reviewedDraftPatch({...row,fields:{...row.fields,...patch}},binding,notes,all,{...box,y:.4})).toThrow();
  expect(()=>reviewedDraftPatch(row,binding,notes,all,{...box,y:NaN})).toThrow();
});
