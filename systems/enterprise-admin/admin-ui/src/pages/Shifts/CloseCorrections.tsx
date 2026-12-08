import {useState} from 'react';
import api from '../../api/client';
import {useGuardedRead} from '../../hooks/useGuardedRead';
type Entry={id:string;reason:string;userId:string;oldValue:string;createdAt:string;version:{revision:number;cashNet:string;evidenceRef:string}};
type RecordSet={originalCashNet:string;amendedCashNet:string;entries:Entry[]};
export default function CloseCorrections({path,closeId,fingerprint}:{path:string;closeId:string;fingerprint:string}){
 const [show,setShow]=useState(false),[amount,setAmount]=useState(''),[reference,setReference]=useState(''),[reason,setReason]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const q=useGuardedRead<RecordSet>({queryKey:['closed-corrections',closeId],enabled:show,retry:false,queryFn:async({signal})=>(await api.get(path+'/corrections',{signal})).data.data});
 async function append(){
  if(!q.data||busy)return;setBusy(true);setError('');
  try{await api.post(path+'/corrections',{id:crypto.randomUUID(),expectedRevision:q.data.entries.length,closeId,fingerprint,
   correctedCashNet:amount,evidenceRef:reference,reason});await q.refetch();setAmount('');setReason('');setReference('');}
  catch{setError('未確認更正。請核對負責人身分並重讀歷史，不要重複送出。');}finally{setBusy(false);}
 }
 return <section><button onClick={()=>setShow(!show)} aria-expanded={show}>關帳後更正與稽核紀錄</button>
 {show&&(q.isError?<p role="alert">無法讀取更正紀錄</p>:q.data?<><p>原始日結現金淨額：{q.data.originalCashNet}；更正後實核現金淨額：{q.data.amendedCashNet}。本紀錄不改動原單、退款或庫存。</p>
 <ol>{q.data.entries.map(e=><li key={e.id}>第 {e.version.revision} 次：{e.oldValue} → {e.version.cashNet}，{e.reason}（憑據 {e.version.evidenceRef}、核准人 {e.userId}）</li>)}</ol>
 <label>實核現金淨額（元，可為負） <input value={amount} onChange={e=>setAmount(e.target.value)}/></label>
 <label>憑據編號 <input value={reference} onChange={e=>setReference(e.target.value)}/></label>
 <label>更正原因 <input value={reason} onChange={e=>setReason(e.target.value)}/></label>
 <button disabled={busy||!amount||!reference.trim()||!reason.trim()} onClick={append}>負責人核准並附加更正</button>
 <button disabled={busy} onClick={()=>q.refetch()}>重新讀取</button><p role="status">{error}</p></>:<p>讀取中…</p>)}</section>;
}
