import {useCallback,useState,useLayoutEffect,useRef} from 'react';
import {fieldKeys,fieldNames,readProposal,type Binding,type Field,type Proposal} from '../../domain/receiptOcrReview';
import {saveBlob} from '../../api/requestLifecycle';

export default function ReceiptOcrReview({binding,blob,onClose,reauthorize}:{binding:Binding;blob:Blob;onClose:()=>void;reauthorize:(signal:AbortSignal)=>Promise<void>}){
  const [url,setUrl]=useState(''),[data,setData]=useState<Proposal|null>(null),[error,setError]=useState(''),[focus,setFocus]=useState<{field:Field;i:number}|null>(null);
  const [notes,setNotes]=useState<Partial<Record<Field,string>>>({}),[checked,setChecked]=useState<Partial<Record<Field,boolean>>>({});
  const [verifying,setVerifying]=useState(false),[suspended,setSuspended]=useState(false);
  const pending=useRef<AbortController|null>(null);
  const verify=useCallback(async (prepare?:()=>Promise<()=>void>|(()=>void))=>{
    pending.current?.abort();
    if(document.visibilityState!=='visible'){setSuspended(true);setVerifying(false);return;}
    const ac=new AbortController();pending.current=ac;setVerifying(true);
    try{
      const commit=await prepare?.();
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
    setData(null);setNotes({});setChecked({});setFocus(null);setError('');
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
  return <section aria-label="離線 OCR 人工核對"><h3>離線 OCR 人工核對（試用）</h3>
    <p>目前為草稿 v{binding.revision}。建議檔不是簽章憑證，也不是已核准的收貨內容。請逐欄對照原圖；本頁不會修改草稿、庫存或付款，離開即清除核對筆記。</p>
    {suspended?<p role="status">重新確認原圖與草稿版本中，暫不顯示核對內容。</p>:<>
    <button type="button" disabled={verifying} onClick={()=>void verify(()=>()=>saveBlob(new Blob([JSON.stringify(binding)],{type:'application/json'}),'receipt-original-binding.json'))}>下載離線辨識用識別檔</button>
    <label>選擇本機 OCR 建議檔<input type="file" accept=".json,application/json" disabled={verifying} onChange={e=>{const file=e.currentTarget.files?.[0];e.currentTarget.value='';open(file);}}/></label>
    {error&&<p role="alert">{error}</p>}
    {url&&<div style={{position:'relative',maxWidth:560,width:'100%',lineHeight:0}}>
      <img alt="已核對識別碼的收貨原圖" src={url} style={{width:'100%',height:'auto'}}/>
      {picked&&<span aria-label="來源文字範圍" style={{position:'absolute',pointerEvents:'none',boxSizing:'border-box',border:'2px solid #b42318',
        left:picked.x*100+'%',top:picked.y*100+'%',width:picked.width*100+'%',height:picked.height*100+'%'}}/>}
    </div>}
    {data&&<>{fieldKeys.map(f=><fieldset key={f} disabled={verifying}><legend>{fieldNames[f]}</legend>
      {data.fields[f].length===0?<p>未辨識。請看原圖；無證據可保留未知。</p>:<>
      {data.fields[f].length>1&&<p>有多筆辨識，不會自動選擇或合併。</p>}
      {data.fields[f].map((obs,i)=><button type="button" key={i} onClick={()=>setFocus({field:f,i})}>看原圖位置：{obs.literal}</button>)}</>}
      <label>人工核對值（可空白）<input aria-label={fieldNames[f]+'人工核對值'} value={notes[f]??''} maxLength={192} onChange={e=>{setNotes({...notes,[f]:e.target.value});setChecked({...checked,[f]:false});}}/></label>
      <label><input type="checkbox" checked={!!checked[f]} onChange={e=>{const value=e.target.checked;if(!value){setChecked(current=>({...current,[f]:false}));return;}void verify(()=>()=>setChecked(current=>({...current,[f]:true})));}}/>已對照原圖{!notes[f]?'，此欄保留未知':''}</label>
    </fieldset>)}<p role="status">已逐欄核對 {fieldKeys.filter(f=>checked[f]).length}/6；未寫入草稿或過帳。</p></>}</>}
    <button type="button" onClick={onClose}>關閉並清除核對筆記</button>
  </section>;
}
