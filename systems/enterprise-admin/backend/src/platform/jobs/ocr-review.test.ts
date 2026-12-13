import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readReview } from './ocr-review';

const binding = {
  schema:'receipt-original-binding/v1',draftId:randomUUID(),revision:1,assetId:randomUUID(),sha256:'3'.repeat(64),
};
const box = {x:0.2,y:0.7,width:0.5,height:0.1};
const observation = {literal:'O0I1-5S',confidence:1,bbox:box,page:1};
const fields = {
  productCode:[],productName:[],lot:[observation,{...observation,literal:'00I1-5S'}],
  expiry:[],quantity:[{...observation,literal:'0002'}],unit:[],
};
const sample = {schema:'receipt-ocr-review/v1',binding,engine:'apple-vision',engineRevision:3,
  coordinates:'oriented-top-left-normalized',reviewRequired:true,fields};

describe('original-bound offline proposal',()=>{
  it('retains conflicting high-confidence literals, leading zeroes and omissions as evidence only',()=>{
    expect(readReview(sample,binding)).toStrictEqual(sample);
  });
  it.each([
    {draftId:randomUUID()},{assetId:randomUUID()},{revision:2},{sha256:'2'.repeat(64)},
  ])('rejects a changed source %o',change=>{
    expect(()=>readReview(sample,{...binding,...change})).toThrow('Invalid OCR proposal');
  });
  it.each([
    {reviewRequired:false},{approve:true},{engineRevision:4},{coordinates:'unknown'},
    {binding:{...binding,path:'untrusted'}},{fields:{...fields,price:[]}},
    {fields:{...fields,unit:Array(118).fill(observation)}},
  ])('rejects unknown, excessive or unsupported data %#',change=>{
    expect(()=>readReview({...sample,...change},binding)).toThrow('Invalid OCR proposal');
  });
  it.each([
    {confidence:NaN},{confidence:1.01},{literal:'a\nb'},{literal:'x'.repeat(385)},
    {bbox:{...box,width:0}},{bbox:{...box,y:0.91}},{page:2},{corrected:true},
  ])('rejects invalid or mutated observations %#',change=>{
    const lot = [{...observation,...change}];
    expect(()=>readReview({...sample,fields:{...fields,lot}},binding)).toThrow('Invalid OCR proposal');
  });
});
