import { useLayoutEffect, useRef, useState } from 'react';
import {
  cancelReceiptOcrV1, readReceiptOcrProposalV1, readReceiptOcrStatusV1, scheduleReceiptOcrV1,
} from '../../api/contract-client.generated';
import {
  ocrStatusResponse, ocrJobResponse, ocrCancelResponse, ocrProposalResponse,
  ocrScheduleBody, readOcrReply, type OcrStatus,
} from '../../../../packages/contracts/src/v2/receipt-ocr';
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
type Job = NonNullable<OcrStatus['job']>;

// A cancelled lease cannot be claimed again. A manual requeue has a new ID.
// Do not accept a delayed status response that would re-enable a proposal.
function follows(previous: Job, next: Job | null): boolean {
  if (!next || next.id !== previous.id || next.fence < previous.fence) return false;
  if (previous.state === 'CANCELLING') {
    return next.fence === previous.fence && (next.state === 'CANCELLING' || next.state === 'CANCELLED');
  }
  if (['CANCELLED', 'DONE', 'DEAD', 'STALE'].includes(previous.state)) {
    return next.state === previous.state && next.fence === previous.fence;
  }
  return true;
}

type Props = {
  binding:Binding;
  busy:boolean;
  verify:(prepare:(signal:AbortSignal)=>Promise<()=>void>)=>Promise<void>;
  open:(proposal:Proposal)=>void;
};

export default function ReceiptOcrQueue({binding,busy,verify,open}:Props) {
  const [current,setCurrent] = useState<OcrStatus|null>(null);
  const [error,setError] = useState('');
  const [pending,setPending] = useState(false);
  const active = useRef(false);
  // Keep acknowledged cancellations for this review even when a failed read
  // hides the visible job or a manual requeue returns a different job ID.
  const cancellations = useRef(new Map<string, Job>());
  const focus = useRef<HTMLParagraphElement>(null);
  const original = { id: binding.draftId, revision: String(binding.revision), assetId: binding.assetId };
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
        // Only the commit returned to verify may retain this receipt, after
        // the parent has checked access to the same original and revision.
        let cancellation: Job | undefined;
        try {
          const config = { signal, timeout: 8_000 };
          const mutation = { ...config, _retry: true };
          if (action==='view' && job?.state==='DONE') {
            const reply = await readReceiptOcrProposalV1({ ...original, jobId: job.id }, config);
            const { data } = readOcrReply(ocrProposalResponse, reply);
            const proposal = readProposal(JSON.stringify(data), binding);
            return ()=>open(proposal);
          }
          let expected: Job | undefined;
          if (action === 'start' && canStart) {
            const request = ocrScheduleBody.parse({ sha256: binding.sha256, predecessor: job?.id ?? null });
            const receipt = readOcrReply(ocrJobResponse, await scheduleReceiptOcrV1(original, request, mutation));
            if (receipt.data.id === request.predecessor) throw new Error();
            expected = receipt.data;
          }
          if (action === 'cancel' && job) {
            const receipt = readOcrReply(ocrCancelResponse, await cancelReceiptOcrV1({ ...original, jobId: job.id }, mutation));
            if (!follows(job, receipt.data)) throw new Error();
            cancellation = receipt.data;
            expected = receipt.data;
          }
          const next = readOcrReply(ocrStatusResponse, await readReceiptOcrStatusV1(original, config)).data;
          if (expected && !follows(expected, next.job)) throw new Error();
          if (!expected && job && job.id === next.job?.id && !follows(job, next.job)) throw new Error();
          const prior = next.job && cancellations.current.get(next.job.id.toLowerCase());
          if (prior && !follows(prior, next.job)) throw new Error();
          if (!next.job && cancellations.current.size > 0) throw new Error();
          return ()=>{
            if (next.job?.state === 'CANCELLING' || next.job?.state === 'CANCELLED') {
              cancellations.current.set(next.job.id.toLowerCase(), next.job);
            }
            setCurrent(next);
          };
        } catch {
          return ()=>{
            if (cancellation) cancellations.current.set(cancellation.id.toLowerCase(), cancellation);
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
