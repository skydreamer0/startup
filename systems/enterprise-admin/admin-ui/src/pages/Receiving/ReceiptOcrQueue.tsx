import { useLayoutEffect, useRef, useState } from 'react';
import api from '../../api/client';
import { readProposal, type Binding, type Proposal } from '../../domain/receiptOcrReview';

const states = {
  READY: '已排隊。離開此頁仍會保留工作，可稍後查回。',
  RUNNING: '主機正在辨識，完成後仍須逐欄核對。',
  CANCELLING: '正在停止辨識。請稍後重新查詢。',
  CANCELLED: '已取消辨識。原圖和草稿維持原狀。',
  DEAD: '已達重試上限。可繼續人工收貨，或確認主機狀態後重試。',
  STALE: '草稿版本已變更。請重新開啟目前版本。',
  DONE: '辨識建議已備妥。尚未帶入草稿或入庫。',
};
type Job = {id:string; state:keyof typeof states; fence:number};
type Status = {enabled:boolean; job:Job|null};
type Props = {
  binding:Binding;
  busy:boolean;
  verify:(prepare:(signal:AbortSignal)=>Promise<()=>void>)=>Promise<void>;
  open:(proposal:Proposal)=>void;
};

function status(raw: unknown):Status {
  const data = raw as Partial<Status>|null;
  if (typeof data?.enabled==='boolean') {
    const job = data.job;
    if (job===null || (job && typeof job.id==='string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(job.id) &&
        typeof job.state==='string' && Object.prototype.hasOwnProperty.call(states,job.state) &&
        Number.isInteger(job.fence) && job.fence>=0 && job.fence<=3)) return {enabled:data.enabled,job};
  }
  throw new Error('Unexpected OCR status');
}

export default function ReceiptOcrQueue({binding,busy,verify,open}:Props) {
  const [current,setCurrent] = useState<Status|null>(null);
  const [error,setError] = useState('');
  const [pending,setPending] = useState(false);
  const active = useRef(false);
  const focus = useRef<HTMLParagraphElement>(null);
  const base = '/receiving-drafts/'+encodeURIComponent(binding.draftId)+'/history/'+binding.revision+
    '/originals/'+encodeURIComponent(binding.assetId)+'/ocr';
  const job = current?.job;
  const canStart = current?.enabled && (!job || job.state==='CANCELLED' || job.state==='DEAD');
  useLayoutEffect(()=>{if (current || error) focus.current?.focus();},[current,error]);
  async function perform(action:'status'|'start'|'cancel'|'view') {
    if (active.current || busy) return;
    active.current=true;
    setPending(true);
    setError('');
    try {
      await verify(async signal=>{
        try {
          const config = {signal,timeout:8_000};
          if (action==='view' && job?.state==='DONE') {
            const {data}=await api.get(base+'/'+job.id+'/proposal',config);
            if (data?.success!==true) throw new Error();
            const proposal=readProposal(JSON.stringify(data.data),binding);
            return ()=>open(proposal);
          }
          if (action==='start' && canStart) {
            await api.post(base,{sha256:binding.sha256,predecessor:job?.id??null},config);
          }
          if (action==='cancel' && job) await api.delete(base+'/'+job.id,config);
          const {data}=await api.get(base,config);
          if (data?.success!==true) throw new Error();
          const next=status(data.data);
          return ()=>setCurrent(next);
        } catch {
          return ()=>{
            setCurrent(null);
            setError(action==='view'?'無法核對這份建議的格式或來源。未帶入任何欄位。':
              '未確認辨識狀態，請先重新查詢。仍可選擇本機建議檔或人工收貨。');
          };
        }
      });
    } finally {
      active.current=false;
      setPending(false);
    }
  }

  return <div className="ocr-queue" role="group" aria-label="主機離線辨識">
    <div className="ocr-queue-actions">
      <button className="btn btn-ghost" type="button" disabled={busy||pending}
        onClick={()=>void perform('status')}>查詢主機辨識進度</button>
      {canStart&&<button className="btn btn-ghost ocr-action" type="button" disabled={busy||pending}
        onClick={()=>void perform('start')}>{job?'重新排入辨識':'送出離線辨識'}</button>}
      {(job?.state==='RUNNING'||job?.state==='READY')&&<button className="btn btn-ghost" type="button" disabled={busy||pending}
        onClick={()=>void perform('cancel')}>取消這次辨識</button>}
      {job?.state==='DONE'&&<button className="btn btn-ghost ocr-action" type="button" disabled={busy||pending}
        onClick={()=>void perform('view')}>開啟建議並人工核對</button>}
    </div>
    <p tabIndex={-1} ref={focus} role={error?'alert':'status'}>{pending?'正在核對原圖及辨識狀態…':
      error || (job ? states[job.state]+(job.fence>0?' 已執行 '+job.fence+' 次。':'') :
      current?.enabled?'這張原圖尚未排入辨識。':
      current?'主機尚未開放辨識。可選擇本機建議檔或人工收貨。':
      '查詢不會啟動辨識。只在本機處理這張已保存的原圖。')}</p>
  </div>;
}
