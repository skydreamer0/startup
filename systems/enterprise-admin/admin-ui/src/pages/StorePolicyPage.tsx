import {useState} from 'react';
import api from '../api/client';
import {useAuth} from '../hooks/authContext';
import {useGuardedRead} from '../hooks/useGuardedRead';

interface Rules {schema:1; refund:{windowDays:number; afterWindow:'DENY'|'OWNER_WITH_REASON';partial:boolean;authority:'SUPERVISOR';tender:'SINGLE_ORIGINAL';physicalReturn:'SEPARATE'}; closing:Record<string,unknown>; returns:Record<string,unknown>}
interface Event {id:string; revision:number; kind:'PROPOSE'|'ACTIVATE'|'REVOKE';actor_id:string;recorded_at:string;reason:string;rules:Rules|null}
interface State {defaults:Rules;active:{id:string;rules:Rules}|null;office:'OWNER'|'SUPERVISOR';events:Event[]}
const path='/organization/operating-policy';
const eventName={PROPOSE:'提案',ACTIVATE:'核准啟用',REVOKE:'停用'};
export default function StorePolicyPage(){
 const {user}=useAuth();
 const q=useGuardedRead<State>({queryKey:['single-store-policy'],retry:false,queryFn:async({signal})=>(await api.get(path,{signal})).data.data});
 if(!q.data||q.isError)return <main><h1>門市營運政策</h1><p>{q.isFetching?'讀取中…':'無法讀取。請用獲委任的主管或負責人帳號及密碼登入。'}</p><button onClick={()=>q.refetch()}>重新讀取</button></main>;
 return <Editor key={user?.id+':'+(q.data.events[0]?.revision??0)} data={q.data} reload={()=>q.refetch()}/>;
}
function Editor({data,reload}:{data:State;reload:()=>unknown}){
 const latest=data.events[0], draft=latest?.kind==='PROPOSE'?latest:null;
 const source=draft?.rules??data.active?.rules??data.defaults;
 const [days,setDays]=useState(String(source.refund.windowDays)),[partial,setPartial]=useState(source.refund.partial),
 [after,setAfter]=useState(source.refund.afterWindow),[reason,setReason]=useState(''),[busy,setBusy]=useState(false),[notice,setNotice]=useState('');
 async function post(kind:Event['kind']){
  if(busy||!reason.trim())return;setBusy(true);setNotice('');
  const ref=kind==='ACTIVATE'?draft?.id:data.active?.id;
  const payload={kind,id:crypto.randomUUID(),expectedRevision:latest?.revision??0,reason:reason.trim(),
   ...(kind==='PROPOSE'?{rules:{...source,refund:{...source.refund,windowDays:Number(days),afterWindow:after,partial}}}:{proposalId:ref})};
  try{await api.post(path,payload);await reload();}catch{setNotice('未確認變更。請重新讀取異動紀錄，不要重複送出。');}finally{setBusy(false);}
 }
 return <main><h1>門市營運政策</h1>
 <p>{data.active?'已啟用：'+data.active.id:'尚未啟用。預設值不會自動授權營運。'}</p>
 <section><h2>退款規則提案</h2>
 <label>購買日起可退天數（含購買日） <input type="number" min="1" max="365" value={days} onChange={e=>setDays(e.target.value)}/></label>
 <label>逾期退款 <select value={after} onChange={e=>setAfter(e.target.value as Rules['refund']['afterWindow'])}><option value="OWNER_WITH_REASON">負責人說明原因後例外核准</option><option value="DENY">不接受</option></select></label>
 <label><input type="checkbox" checked={partial} onChange={e=>setPartial(e.target.checked)}/>允許部分退款</label>
 <p>主管操作，限原單、原付款及剩餘金額。混合付款不提供退款；退款不增加庫存。</p>
 <h2>本版安全規則</h2><p>台灣時間午夜切日，不跨午夜開班。日結須由主管確認及對帳；退回品只入隔離庫，不可恢復可售。</p>
 <label>本次異動原因 <input maxLength={300} value={reason} onChange={e=>setReason(e.target.value)}/></label>
 <p><button disabled={busy||!reason.trim()||!Number.isInteger(Number(days))||Number(days)<1||Number(days)>365} onClick={()=>post('PROPOSE')}>儲存為新提案</button></p></section>
 {data.office==='OWNER'&&<section><h2>負責人核准</h2>
 {draft?.rules&&<p>待核准版本 #{draft.revision}：{draft.rules.refund.windowDays} 天、{draft.rules.refund.partial?'可部分退款':'限全額退款'}，{draft.rules.refund.afterWindow==='DENY'?'逾期不接受':'逾期需負責人說明'}。按鈕啟用的是這份已保存提案，不是未儲存的表單。</p>}
 {draft&&<button onClick={()=>post('ACTIVATE')} disabled={busy||!reason.trim()}>核准並啟用 #{draft.revision}</button>}
 {data.active&&<button onClick={()=>post('REVOKE')} disabled={busy||!reason.trim()}>停用目前版本</button>}</section>}
 <p role="status">{notice}</p><button disabled={busy} onClick={()=>reload()}>重新讀取紀錄</button>
 <h2>版本與異動紀錄</h2><ol>{data.events.map(e=><li key={e.id}>#{e.revision} {eventName[e.kind]} · {new Date(e.recorded_at).toLocaleString('zh-TW',{timeZone:'Asia/Taipei'})} · {e.reason} · 操作者 {e.actor_id}</li>)}</ol></main>;
}
