import {useCallback,useState,useLayoutEffect,useRef} from 'react';
import {fieldKeys,fieldNames,readProposal,type Binding,type Field,type Proposal} from '../../domain/receiptOcrReview';
import {reviewedDraftPatch, type DraftHandoff} from '../../domain/reviewedOriginalHandoff';
import {saveBlob} from '../../api/requestLifecycle';
import ReceiptOcrQueue, { type CancelledJobs } from './ReceiptOcrQueue';
import './ReceiptOcrReview.css';

export default function ReceiptOcrReview({binding,blob,onClose,reauthorize,handoff}:{handoff?:DraftHandoff;binding:Binding;blob:Blob;onClose:()=>void;reauthorize:(signal:AbortSignal)=>Promise<void>}){
  const [url,setUrl]=useState(''),[data,setData]=useState<Proposal|null>(null),[error,setError]=useState(''),[focus,setFocus]=useState<{field:Field;i:number}|null>(null);
  const [notes,setNotes]=useState<Partial<Record<Field,string>>>({}),[checked,setChecked]=useState<Partial<Record<Field,boolean>>>({});
  const [lineId,setLineId]=useState('');
  const [verifying,setVerifying]=useState(false),[suspended,setSuspended]=useState(false);
  // A visibility change unmounts the queue, but does not end this review.
  // Keep only verified cancellation receipts here. They are never persisted
  // and leave memory along with this review of the original.
  const cancellations=useRef<CancelledJobs>(new Map());
  const pending=useRef<AbortController|null>(null);
  const verify=useCallback(async (prepare?:(signal:AbortSignal)=>Promise<()=>void>|(()=>void))=>{
    pending.current?.abort();
    if(document.visibilityState!=='visible'){setSuspended(true);setVerifying(false);return;}
    const ac=new AbortController();pending.current=ac;setVerifying(true);
    try{
      const commit=await prepare?.(ac.signal);
      if(ac.signal.aborted)return;
      await reauthorize(ac.signal);
      if(ac.signal.aborted||document.visibilityState!=='visible')return;
      setSuspended(false);
      commit?.();
    }catch{
      if(!ac.signal.aborted)setSuspended(true); // Parent clears the stale review.
    }finally{
      if(pending.current===ac){pending.current=null;if(!ac.signal.aborted)setVerifying(false);}
    }
  },[reauthorize]);
  useLayoutEffect(()=>{
    const local=URL.createObjectURL(blob);setUrl(local);
    return ()=>{pending.current?.abort();URL.revokeObjectURL(local);};
  },[blob]);
  useLayoutEffect(()=>{
    function visibility(){
      // Hide old pixels, proposals and manual notes before the foreground check.
      setSuspended(true);
      void verify();
    }
    function pageRestored(e:PageTransitionEvent){if(e.persisted)visibility();}
    document.addEventListener('visibilitychange',visibility);
    window.addEventListener('pageshow',pageRestored);
    if(document.visibilityState!=='visible')visibility();
    return ()=>{
      pending.current?.abort();
      document.removeEventListener('visibilitychange',visibility);
      window.removeEventListener('pageshow',pageRestored);
    };
  },[verify]);
  function open(file:File|undefined){
    if(!file)return;
    setData(null);setLineId('');setNotes({});setChecked({});setFocus(null);setError('');
    void verify(async ()=>{
      try{
        if(file.size>256*1024)throw new Error();
        const next=readProposal(await file.text(),binding);
        return ()=>setData(next);
      }catch{
        return ()=>setError('建議檔格式錯誤，或不屬於這張原圖／草稿版本。沒有帶入任何欄位。');
      }
    });
  }
  const picked=focus&&data?.fields[focus.field][focus.i]?.bbox;
  return <section className="receipt-ocr-review" aria-label="離線 OCR 人工核對"><h3>離線 OCR 人工核對（試用）</h3>
    <p>目前為草稿 v{binding.revision}。建議檔不是簽章憑證，也不是已核准的收貨內容。請逐欄對照原圖；核對不會自動修改草稿、庫存或付款。離開後不保留未帶入的筆記。</p>
    {suspended?<p role="status">重新確認原圖與草稿版本中，暫不顯示核對內容。</p>:<>
    {!data&&<ReceiptOcrQueue binding={binding} busy={verifying} verify={verify} cancellations={cancellations}
      open={proposal=>{setError('');setData(proposal);}} />}
    <button className="btn btn-ghost" type="button" disabled={verifying} onClick={()=>void verify(()=>()=>saveBlob(new Blob([JSON.stringify(binding)],{type:'application/json'}),'receipt-original-binding.json'))}>下載離線辨識用識別檔</button>
    <label className="ocr-file-label">選擇本機 OCR 建議檔<input type="file" accept=".json,application/json" disabled={verifying} onChange={e=>{const file=e.currentTarget.files?.[0];e.currentTarget.value='';open(file);}}/></label>
    {error&&<p role="alert">{error}</p>}
    {url&&<div style={{position:'relative',maxWidth:560,width:'100%',lineHeight:0}}>
      <img alt="已核對識別碼的收貨原圖" src={url} style={{width:'100%',height:'auto'}}/>
      {picked&&<span aria-label="來源文字範圍" style={{position:'absolute',pointerEvents:'none',boxSizing:'border-box',border:'2px solid #b42318',
        left:picked.x*100+'%',top:picked.y*100+'%',width:picked.width*100+'%',height:picked.height*100+'%'}}/>}
    </div>}
    {data&&<>{fieldKeys.map(f=><fieldset key={f} disabled={verifying}><legend>{fieldNames[f]}</legend>
      {data.fields[f].length===0?<p>未辨識。請看原圖；無證據可保留未知。</p>:<>
      {data.fields[f].length>1&&<p>有多筆辨識，不會自動選擇或合併。</p>}
      {data.fields[f].map((obs,i)=><button className="btn btn-ghost" type="button" key={i} onClick={()=>setFocus({field:f,i})}>看原圖位置：{obs.literal}</button>)}</>}
      <label className="ocr-value-label">人工核對值（可空白）<input aria-label={fieldNames[f]+'人工核對值'} value={notes[f]??''} maxLength={192} onChange={e=>{setNotes({...notes,[f]:e.target.value});setChecked({...checked,[f]:false});}}/></label>
      <label className="ocr-confirm-label"><input type="checkbox" checked={!!checked[f]} onChange={e=>{const value=e.target.checked;if(!value){setChecked(current=>({...current,[f]:false}));return;}void verify(()=>()=>setChecked(current=>({...current,[f]:true})));}}/>已對照原圖{!notes[f]?'，此欄保留未知':''}</label>
    </fieldset>)}<p role="status">已逐欄核對 {fieldKeys.filter(f=>checked[f]).length}/6；未寫入草稿或過帳。</p>
      {handoff&&<fieldset disabled={verifying}><legend>帶入未保存的草稿行</legend>
        <p>只帶入人工確認的批號、完整效期及單據數量，保留原圖來源。不會選取商品、換算單位、填寫實到數量、覆寫已有內容或入庫。</p>
        <label className="ocr-value-label">目標草稿行<select value={lineId} onChange={e=>{setLineId(e.target.value);setError('');}}>
          <option value="">請選擇</option>{handoff.lines.map((line,i)=><option key={line.id} value={line.id} disabled={!!line.review}>第 {i+1} 行{line.review?'（已核對）':''}</option>)}</select></label>
        <button className="btn btn-ghost" type="button" disabled={!lineId||!fieldKeys.every(f=>checked[f])} onClick={()=>{
          const line=handoff.lines.find(row=>row.id===lineId);
          if(!line)return;
          try{reviewedDraftPatch(line,binding,notes,checked);}catch(e){setError((e as Error).message);return;}
          void verify(()=>()=>handoff.apply(lineId,binding,notes,checked));
        }}>將已核對值帶入草稿（不保存）</button>
      </fieldset>}
    </>}</>}
    <button className="btn btn-ghost" type="button" onClick={onClose}>關閉並清除核對筆記</button>
  </section>;
}
