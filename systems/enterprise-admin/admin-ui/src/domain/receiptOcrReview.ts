// Presentation only. Never imports the backend, infers a quantity or mutates a draft.
export const fieldNames={productCode:'商品代碼',productName:'商品名稱',lot:'批號',expiry:'效期',quantity:'數量',unit:'單位'} as const;
export type Field=keyof typeof fieldNames;
export const fieldKeys=Object.keys(fieldNames) as Field[];
export type Binding={schema:'receipt-original-binding/v1';draftId:string;assetId:string;revision:number;sha256:string};
export type Box={x:number;y:number;width:number;height:number};
type Observation={literal:string;page:1;confidence:number;bbox:Box};
type Fields=Record<Field,Observation[]>;
export type Proposal={schema:'receipt-ocr-review/v1';binding:Binding;engine:'apple-vision';engineRevision:3;reviewRequired:true;coordinates:'oriented-top-left-normalized';fields:Fields};
export type EngineIdentity=Readonly<{engine:'rapidocr'|'paddleocr'|'tesseract'|'apple-vision';engineVersion:string;modelManifestSha256:string}>;
type Row={bbox:Box;fields:Fields};
export type ProposalV2={schema:'receipt-ocr-review/v2';binding:Binding;engineIdentity:EngineIdentity;reviewRequired:true;coordinates:'oriented-top-left-normalized';rows:Row[]};

// Build-owned allowlist of vetted complete inventories (not user-uploaded JSON).
// Empty until selection, inventory audit and host acceptance. V1 is unchanged.
const approvedEngines:readonly EngineIdentity[]=Object.freeze([]);
function check(ok:unknown):asserts ok{if(!ok)throw new Error('Invalid proposal or different source revision');}
function shape(o:unknown, keys:readonly string[]):asserts o is Record<string,unknown>{
  check(o!==null&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.prototype.hasOwnProperty.call(o,k)));
}
function fraction(v:unknown):v is number{return typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=1;}
function box(input:unknown):asserts input is Box{
  shape(input,['x','y','width','height']);const {x,y,width,height}=input;
  check(fraction(x)&&fraction(y)&&fraction(width)&&width>0&&fraction(height)&&height>0&&x+width<=1.000001&&y+height<=1.000001);
}
function checkFields(input:unknown,remaining:{observations:number},row?:Box):void{
  let top=0,bottom=1.000001,tallest=0,fieldCount=0,hasIdentityColumn=false;
  shape(input,fieldKeys);
  for(const f of fieldKeys){
    const entries=input[f];check(Array.isArray(entries));remaining.observations-=entries.length;check(remaining.observations>=0);
    if(entries.length){fieldCount++;if(f==='productCode'||f==='productName')hasIdentityColumn=true;}
    for(const entry of entries){
      shape(entry,['literal','page','confidence','bbox']);
      check(typeof entry.literal==='string'&&entry.literal.length>0&&entry.literal.length<=384&&[...entry.literal].every(ch=>ch.charCodeAt(0)>=32)&&entry.page===1&&fraction(entry.confidence));
      box(entry.bbox);
      if(row){const b=entry.bbox;
        top=Math.max(top,b.y);bottom=Math.min(bottom,b.y+b.height);tallest=Math.max(tallest,b.height);
        check(b.x>=row.x-1e-8&&b.y>=row.y-1e-8&&b.x+b.width<=row.x+row.width+1e-8&&b.y+b.height<=row.y+row.height+1e-8);}
    }
  }
  // Recheck the actual observation bands, not just an unsigned row envelope.
  if(row)check(hasIdentityColumn&&fieldCount>=2&&bottom-top+1e-8>=.45*tallest);
}
function checkBinding(o:Record<string,unknown>,expected:Binding){
  check(o.reviewRequired===true&&o.coordinates==='oriented-top-left-normalized');
  shape(o.binding,['schema','assetId','draftId','revision','sha256']);
  const b=o.binding;check(b.schema===expected.schema&&b.assetId===expected.assetId&&b.draftId===expected.draftId&&b.revision===expected.revision&&b.sha256===expected.sha256);
}
function parseV1(o:unknown,expected:Binding):Proposal{
  shape(o,['schema','binding','engine','engineRevision','reviewRequired','coordinates','fields']);
  check(o.schema==='receipt-ocr-review/v1'&&o.engine==='apple-vision'&&o.engineRevision===3);
  checkBinding(o,expected);checkFields(o.fields,{observations:120});
  return o as Proposal;
}
// Keep the existing v1-only entry exact; callers must explicitly opt into v2.
export function readProposal(text:string,expected:Binding):Proposal{
  check(text.length<=256*1024);return parseV1(JSON.parse(text),expected);
}
export function readReviewFile(text:string,expected:Binding,trusted:readonly EngineIdentity[]=approvedEngines):Proposal|ProposalV2{
  check(text.length<=256*1024);
  const o:unknown=JSON.parse(text);
  if(!(o&&typeof o==='object'&&'schema' in o&&o.schema==='receipt-ocr-review/v2'))return parseV1(o,expected);
  return parseV2(o,expected,trusted);
}
function parseV2(o:unknown,expected:Binding,trusted:readonly EngineIdentity[]):ProposalV2{
  shape(o,['schema','binding','engineIdentity','reviewRequired','coordinates','rows']);checkBinding(o,expected);
  const id=o.engineIdentity;shape(id,['engine','engineVersion','modelManifestSha256']);
  check(['rapidocr','paddleocr','tesseract','apple-vision'].some(name=>name===id.engine)&&
    typeof id.engineVersion==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,79}$/.test(id.engineVersion)&&
    typeof id.modelManifestSha256==='string'&&/^[a-f0-9]{64}$/.test(id.modelManifestSha256)&&
    trusted.some(p=>p.engine===id.engine&&p.engineVersion===id.engineVersion&&p.modelManifestSha256===id.modelManifestSha256));
  check(Array.isArray(o.rows)&&o.rows.length<=60);
  const remaining={observations:120};let previousBottom=0;
  for(const row of o.rows){
    shape(row,['bbox','fields']);box(row.bbox);
    // One page, physically distinct row bands, no ambiguous overlapping rows.
    check(row.bbox.y>=previousBottom-1e-8);previousBottom=row.bbox.y+row.bbox.height;
    checkFields(row.fields,remaining,row.bbox);
  }
  return o as ProposalV2;
}
