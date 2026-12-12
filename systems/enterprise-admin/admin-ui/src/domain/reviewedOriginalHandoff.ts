import { issuesFor, type ReceiptLine, type ReceiptFields } from './receiptDraft';
import { fieldKeys, type Field, type Binding, type Box } from './receiptOcrReview';

export type ReviewedNotes = Partial<Record<Field, string>>;
export type DraftHandoff = {
  lines: readonly ReceiptLine[];
  apply(lineId: string, binding: Binding, notes: ReviewedNotes, checked: Partial<Record<Field, boolean>>, sourceRow?: Box): void;
};

// Only a person's reviewed literals, never OCR observations. A printed count
// is not a delivered count; neither the product nor package unit can be inferred.
export function reviewedDraftPatch(line: ReceiptLine, binding: Binding, notes: ReviewedNotes, checked: Partial<Record<Field, boolean>>, sourceRow?: Box): Partial<ReceiptFields> {
  if(line.review || fieldKeys.some(k => checked[k] !== true)) throw new Error('需先逐欄核對，並選擇尚未核對的草稿行。');
  const patch: Record<string,string> = {};
  for(const [note,field] of [['lot','batchNumber'],['expiry','expiryDate'],['quantity','orderedQuantity']] as const){
    const value = notes[note];
    if(typeof value !== 'string' || !value.trim()) continue;
    if(value.length > 192 || [...value].some(c=>c.charCodeAt(0)<32)) throw new Error('人工核對值格式不符。');
    if(line.fields[field] && line.fields[field] !== value) throw new Error('與草稿已有內容不同，請回到草稿人工核對，不會覆寫。');
    patch[field] = value;
  }
  if(!Object.keys(patch).length) throw new Error('沒有可帶入的批號、完整效期或單據數量。');
  let source = 'ocr:'+binding.assetId+':v'+binding.revision+':'+binding.sha256;
  if(sourceRow){
    const {x,y,width,height}=sourceRow;
    if(![x,y,width,height].every(n=>Number.isFinite(n)&&n>=0&&n<=1)||width<=0||height<=0||x+width>1.000001||y+height>1.000001)
      throw new Error('無法確認原圖商品列位置。');
    // Original oriented page coordinates in millionths; compact enough for the existing reference.
    source += ':r1@'+[x,y,width,height].map(n=>Math.round(n*1e6)).join(',');
  }
  if(line.fields.sourceReference && line.fields.sourceReference!==source) throw new Error('草稿行已有其他來源，不會覆寫。');
  if(issuesFor({...line.fields,...patch}).some(i => Object.prototype.hasOwnProperty.call(patch,i.field))) throw new Error('請人工確認日期為 YYYY-MM-DD、單據數量為非負數字；不自動換算。');
  return {...patch,sourceReference:source};
}
