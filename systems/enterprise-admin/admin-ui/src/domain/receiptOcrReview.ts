// Presentation-only boundary for unsigned, bounded local proposals. No import of
// the backend, no write operation, no lookup/normalization of critical fields.
export const fieldNames={productCode:'商品代碼',productName:'商品名稱',lot:'批號',expiry:'效期',quantity:'數量',unit:'單位'} as const;
export type Field=keyof typeof fieldNames;
export const fieldKeys=Object.keys(fieldNames) as Field[];
export type Binding={schema:'receipt-original-binding/v1';draftId:string;assetId:string;revision:number;sha256:string};
type Observation={literal:string;page:1;confidence:number;bbox:{x:number;y:number;width:number;height:number}};
export type Proposal={schema:'receipt-ocr-review/v1';binding:Binding;engine:'apple-vision';engineRevision:3;reviewRequired:true;coordinates:'oriented-top-left-normalized';fields:Record<Field,Observation[]>};
function check(ok:unknown):asserts ok{if(!ok)throw new Error('Invalid proposal or different source revision');}
function shape(o:unknown, keys:readonly string[]):asserts o is Record<string,unknown>{
  check(o!==null&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.prototype.hasOwnProperty.call(o,k)));
}
function fraction(v:unknown):v is number{return typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=1;}
export function readProposal(text:string,expected:Binding):Proposal{
  check(text.length<=256*1024);
  const o:unknown=JSON.parse(text);shape(o,['schema','binding','engine','engineRevision','reviewRequired','coordinates','fields']);
  check(o.schema==='receipt-ocr-review/v1'&&o.engine==='apple-vision'&&o.engineRevision===3&&o.reviewRequired===true&&o.coordinates==='oriented-top-left-normalized');
  shape(o.binding,['schema','assetId','draftId','revision','sha256']);
  const b=o.binding;check(b.schema===expected.schema&&b.assetId===expected.assetId&&b.draftId===expected.draftId&&b.revision===expected.revision&&b.sha256===expected.sha256);
  shape(o.fields,fieldKeys);let count=0;
  for(const f of fieldKeys){
    const entries=o.fields[f];check(Array.isArray(entries));count+=entries.length;check(count<=120);
    for(const entry of entries){shape(entry,['literal','page','confidence','bbox']);
      check(typeof entry.literal==='string'&&entry.literal.length>0&&entry.literal.length<=384&&[...entry.literal].every(ch=>ch.charCodeAt(0)>=32)&&entry.page===1&&fraction(entry.confidence));
      shape(entry.bbox,['x','y','width','height']);const {x,y,width,height}=entry.bbox;
      check(fraction(x)&&fraction(y)&&fraction(width)&&width>0&&fraction(height)&&height>0&&x+width<=1.000001&&y+height<=1.000001);
    }
  }
  return o as Proposal;
}
