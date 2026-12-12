import { useRef, useState } from 'react';
import { checkoutIntents, type CheckoutIntent, type ReviewDecision } from '../api/checkoutIntents';

const labels: Record<CheckoutIntent['status'], string> = {
  PREPARED: '已登記，待確認', UNKNOWN: '付款待確認', CONFLICT: '交易衝突', SUCCEEDED: '已成交，待簽收', RECONCILED: '已對帳',
};

interface Props {
  rows: CheckoutIntent[];
  canReview: boolean;
  refresh: () => Promise<void>;
  viewOriginal: (row:CheckoutIntent, originalId?:string) => Promise<void>;
}

export default function CheckoutCases({ rows, canReview, refresh, viewOriginal }: Props) {
  const [reviews, setReviews] = useState<CheckoutIntent[] | null>(null);
  const [selected, setSelected] = useState('');
  const [decision, setDecision] = useState<ReviewDecision | ''>('');
  const [note, setNote] = useState('');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(false);
  const busy = useRef(false);
  async function run(work: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    setMessage('');
    try { await work(); }
    catch { setMessage('未能完成操作，請核對連線與主管權限，重新整理交易狀態。'); }
    finally { busy.current = false; setLoading(false); }
  }
  function select(id: string) {
    setSelected(id);
    setDecision('');
    setNote('');
  }
  const selectedReview = reviews?.find(row => row.commandId === selected);
  const pending = rows.filter(row => row.needsIdentification || row.status !== 'RECONCILED');
  return (
    <section aria-label="交易查回與對帳" style={{padding:'4px 12px', fontSize:14}}>
      {pending.map(row => <p key={row.submittedCommandId ?? row.commandId}>{labels[row.status]} · {row.commandId}
        {row.needsIdentification ? row.possibleOriginals?.map(item => <button key={item.commandId} disabled={loading}
          onClick={() => run(() => viewOriginal(row,item.commandId))}>確認為 {item.orderNumber ?? item.commandId}，查回原單</button>)
          : row.status === 'SUCCEEDED' && <button disabled={loading} onClick={() => run(() => viewOriginal(row))}>查閱這張原單</button>}</p>)}
      {(pending.length > 0 || message) && <button disabled={loading} onClick={() => run(refresh)}>重新查回交易</button>}
      {canReview && <button disabled={loading} onClick={() => run(async () => {
        setReviews(await checkoutIntents.listReviews()); select('');
      })}>主管付款對帳</button>}
      {reviews && <fieldset disabled={loading} style={{padding:12}}>
        <legend>主管付款對帳</legend>
        {reviews.length === 0 ? <p>目前沒有待對帳交易。</p> :
          <label>待對帳交易 <select value={selected} onChange={event => select(event.target.value)}>
            <option value="">請選擇原意圖</option>
            {reviews.map(row => <option key={row.commandId} value={row.commandId}>{labels[row.status]} · {row.commandId} · 班別 {row.shiftId}</option>)}
          </select></label>}
        {selected && <>
          {selectedReview?.actorId && <p>收銀員 {selectedReview.actorId} · 登記時間 {selectedReview.createdAt}</p>}
          {selectedReview?.summary ? <div>
            <p>{selectedReview.summary.amountSource === 'CATALOG_ESTIMATE' ? '依商品定價估算' : '原意圖預計付款'} {selectedReview.summary.paymentMethod} · {selectedReview.summary.totalAmount ?? '金額未記錄'} 元</p>
            <p>{selectedReview.summary.items.map(line => (line.name || line.productId) + ' × ' + line.quantity).join('、')}{selectedReview.summary.lineCount > selectedReview.summary.items.length && '（共 ' + selectedReview.summary.lineCount + ' 行）'}</p>
            {selectedReview.summary.payments.length > 0 && <p>付款明細 {selectedReview.summary.payments.map(payment => payment.method + ' ' + payment.amount).join('、')}</p>}
          </div> : <p>此筆舊紀錄沒有付款或商品摘要，請依原始憑據核對。</p>}
          {selectedReview?.originalOrder && <p>原單 {selectedReview.originalOrder.orderNumber} ·
            {selectedReview.originalOrder.payments.map(payment => payment.method + ' ' + payment.amount).join('、')}</p>}
          <label>核對結果 <select value={decision} onChange={event => setDecision(event.target.value as ReviewDecision | '')}>
            <option value="">請核對付款及原單後選擇</option>
            <option value="NO_PAYMENT">已確認未付款</option>
            <option value="PAYMENT_VERIFIED">已確認收款，登記人工處理</option>
            <option value="ORIGINAL_VERIFIED">已核實原訂單</option>
          </select></label>
          <label>對帳依據 <input maxLength={300} value={note} onChange={event => setNote(event.target.value)} /></label>
          <button disabled={!decision || !note.trim()} onClick={() => run(async () => {
            if (!decision || !note.trim()) return;
            const row = await checkoutIntents.resolve(selected, decision, note.trim());
            if (row.commandId !== selected || row.status !== 'RECONCILED') throw new Error('未確認');
            setMessage('已儲存對帳結果。');
            select('');
            setReviews(await checkoutIntents.listReviews());
            await refresh();
          })}>確認並記錄對帳</button>
        </>}
        <button onClick={() => {setReviews(null); select('');}}>關閉對帳</button>
      </fieldset>}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
