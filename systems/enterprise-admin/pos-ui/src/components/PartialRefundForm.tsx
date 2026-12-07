import { useRef, useState } from 'react';
import { addExactDecimals } from '../../../packages/contracts/src/common/exact-decimal';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import api from '../api/client';
import type { PosOrderSummary } from '../api/pos';
import { refundOptionsResponse, refundCommandResponse } from '../../../packages/contracts/src/v2/refund';
import { freezePost, readPendingPost, finishPost, recordPostFailure, type PendingPost } from '../../../packages/contracts/src/v2/browser-command';

import { readRefundSnapshot, refundKey, refundPath as path, refundPaths as paths } from './partialRefundIntent';

type RefundOptions = ReturnType<typeof refundOptionsResponse.parse>['data'];

function isAccessDenied(error: unknown): boolean {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  return status === 401 || status === 403;
}

export default function PartialRefundForm({ order, scope, intentSnapshot, recoveryOnly, startWhole=false, onSnapshotChange, onPendingChange }: {
  order: PosOrderSummary;
  scope: string;
  startWhole?: boolean;
  intentSnapshot: string | null | undefined;
  recoveryOnly: boolean;
  onSnapshotChange: (snapshot: string | null) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const key = refundKey(scope, order.id);
  const client = useQueryClient();
  const queryKey = ['refund-options', scope, order.id] as const;
  const options = useQuery<RefundOptions | null>({
    queryKey,
    retry: false,
    queryFn: async ({ signal }) => {
      try {
        const data = refundOptionsResponse.parse(
          (await api.get('/pos/orders/' + encodeURIComponent(order.id) + '/refund-options', { signal })).data,
        ).data;
        if (data.orderId !== order.id) throw new Error('退款選項與原訂單不符');
        return data;
      } catch (error) {
        if (!signal.aborted && isAccessDenied(error)) {
          // Evict private options with a marker that survives failed retries and remount.
          // Only a matching successful read can replace it.
          client.setQueryData(queryKey, null);
        }
        throw error;
      }
    },
  });
  const denied = options.data === null || isAccessDenied(options.error);
  const available = denied ? undefined : options.data;
  const [line, setLine] = useState(''),
    [payment, setPayment] = useState(''),
    [amount, setAmount] = useState(''),
    [qty, setQty] = useState(''),
    [reason, setReason] = useState('');
  const [message, setMessage] = useState(''),
    [receiptMessage, setReceiptMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const [whole,setWhole] = useState(startWhole);
  const fullAnchor=(d?:RefundOptions|null)=>d?.lines.find(l=>l.remainingAmount!=='0' && l.remainingQuantity!=='0');
  const posting = useRef(false);
  const canPrepare = (data?: RefundOptions | null) => whole ? Boolean(data?.policyVersion.startsWith("RC1:") && data.payments.length===1 && data.remainingAmount!=="0" && fullAnchor(data) && reason.trim()) : Boolean(
    data?.lines.some(item => item.orderItemId === line) &&
    data.payments.some(item => item.paymentId === payment) &&
    amount && qty && reason.trim(),
  );
  let saved: ReturnType<typeof readPendingPost> = null,
    unreadable = false;
  try {
    saved = readPendingPost(key, paths);
  } catch {
    unreadable = true;
  }
  // Both checks run before any POST or mutation of sessionStorage. An
  // authorized recovery pins the entire parsed envelope, not just its ID.
  function matchesSelectedIntent(intent: PendingPost | null): boolean {
    if (intent && intent.body.orderId !== order.id) return false;
    return (intent ? JSON.stringify(intent) : null) === intentSnapshot;
  }
  async function submit() {
    if (posting.current) return;
    posting.current = true;
    onPendingChange?.(true);
    setBusy(true);
    setReceiptMessage('');
    let intent: PendingPost | null = null;
    let replay = false;
    try {
      intent = readPendingPost(key, paths);
      if (!matchesSelectedIntent(intent)) {
        intent = null;
        throw new Error('原退款命令已變更，無法從核對視窗另開退款。');
      }
      if (intent?.conflict) return;
      replay = !!intent;
      if (!intent) {
        const current = client.getQueryState<RefundOptions | null>(queryKey);
        const verified = current?.data;
        if (
          !verified ||
          current.status !== 'success' ||
          current.fetchStatus !== 'idle' ||
          !canPrepare(verified)
        )
          throw new Error('請完成退款資料');
        intent = freezePost(key, paths, path, {
          payloadVersion: 2,
          expectedRevision: verified.revision,
          orderId: order.id,
          orderItemId: whole ? fullAnchor(verified)!.orderItemId : line,
          paymentId: whole ? verified.payments[0].paymentId : payment,
          amount: whole ? verified.remainingAmount : amount,
          quantity: whole ? fullAnchor(verified)!.remainingQuantity : qty,
          ...(whole?{wholeOrder:true}:{}),
          reason: reason.trim(),
          policyVersion: verified.policyVersion,
        });
        onSnapshotChange(JSON.stringify(intent));
      }
      const receipt = refundCommandResponse.parse((await api.post(path, intent.body)).data).data;
      if (
        receipt.status !== 'SUCCEEDED' || receipt.commandId !== intent.body.commandId ||
        receipt.result.orderId !== order.id || receipt.result.orderId !== intent.body.orderId ||
        receipt.result.policyVersion !== intent.body.policyVersion ||
        typeof intent.body.expectedRevision !== 'number' || receipt.result.revision !== intent.body.expectedRevision + (receipt.result.lines?.length ?? 1) ||
        (intent.body.wholeOrder===true)!==Boolean(receipt.result.lines) ||
        (receipt.result.lines && (receipt.result.remainingAmount!=='0' || receipt.result.lines[0].orderItemId!==intent.body.orderItemId ||
          receipt.result.lines[0].refundId!==receipt.result.refundId ||
          new Set(receipt.result.lines.map(l=>l.orderItemId)).size!==receipt.result.lines.length ||
          receipt.result.lines.reduce((n,l)=>addExactDecimals(n,l.amount),'0')!==receipt.result.amount)) ||
        receipt.result.amount !== intent.body.amount ||
        receipt.result.quantity !== intent.body.quantity ||
        receipt.result.orderItemId !== intent.body.orderItemId ||
        receipt.result.paymentId !== intent.body.paymentId
      )
        throw new Error('退款收據不一致');
      finishPost(key, intent);
      if (!recoveryOnly) onSnapshotChange(null);
      setAmount('');
      setQty('');
      setLine('');
      setPayment('');
      setReason('');
      setMessage('');
      setReceiptMessage(
        '已登記退款 ' + receipt.result.amount + ' 元，可退款餘額 ' + receipt.result.remainingAmount +
        ' 元。退款營業日 ' + receipt.result.businessDate + '，退款紀錄 ' + receipt.result.refundId + '。',
      );
      void options.refetch();
    } catch (error) {
      if (intent) {
        if (isAccessDenied(error)) {
          // A pre-denial options request may finish late: cancel it before clearing its data.
          void client.cancelQueries({ queryKey, exact: true });
          client.setQueryData(queryKey, null);
        }
        const original = JSON.stringify(intent);
        const before = readRefundSnapshot(scope, order.id);
        setMessage(recordPostFailure(key, intent, replay, error));
        // Only learn a transition performed on the same frozen envelope by
        // recordPostFailure, never a removal or edit made before this handler.
        if (!recoveryOnly && before === original) {
          const after = readRefundSnapshot(scope, order.id);
          if (after === null || after === JSON.stringify({ ...intent, conflict: true })) onSnapshotChange(after);
        }
        void options.refetch();
      } else {
        setMessage(error instanceof Error ? error.message : '無法保存退款命令。');
      }
    } finally {
      posting.current = false;
      setBusy(false);
      onPendingChange?.(false);
    }
  }
  if (unreadable) return <p role="alert">無法讀取已保存的退款命令，請保留本分頁供核對。</p>;
  const mismatched = !matchesSelectedIntent(saved);
  if (mismatched && !receiptMessage && !message) return <p role="alert">原退款命令已變更，無法從核對視窗另開退款。</p>;
  const locked = busy || intentSnapshot !== null;
  return (
    <section aria-label="部分退款">
      {(options.isError || denied) && (
        <>
          <p role="alert">{denied ? '退款資料存取被拒絕，不顯示先前資料。' : '這筆訂單目前無法載入可退款資料。'}</p>
          <button type="button" disabled={busy || options.isFetching} onClick={() => void options.refetch({ cancelRefetch: false })}>
            重試讀取退款資料
          </button>
        </>
      )}
      {available && (
        <fieldset disabled={locked}>
          <p>
            可退款餘額 {available.remainingAmount} {available.currency}
          </p>
          {available.policyVersion.startsWith('RC1:') && <label>
            <input type="checkbox" checked={whole} onChange={e=>setWhole(e.target.checked)} />依原付款一次退清所有剩餘明細
          </label>}
          {whole ? <p>原付款方式：{available.payments[0]?.method}。只退金額，不變動庫存。</p> : <>
          <label>
            商品明細{' '}
            <select aria-label="商品明細" value={line} onChange={(e) => setLine(e.target.value)}>
              <option value="">選擇明細</option>
              {available.lines.map((l) => (
                <option key={l.orderItemId} value={l.orderItemId}>
                  {order.items.find((i) => i.id === l.orderItemId)?.product.name ?? l.productId}（可退{' '}
                  {l.remainingQuantity}）
                </option>
              ))}
            </select>
          </label>
          <label>
            原付款{' '}
            <select aria-label="原付款" value={payment} onChange={(e) => setPayment(e.target.value)}>
              <option value="">選擇付款</option>
              {available.payments.map((p) => (
                <option key={p.paymentId} value={p.paymentId}>
                  {p.method} · {p.remainingAmount}
                </option>
              ))}
            </select>
          </label>
          <label>
            退款數量 <input inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} />
          </label>
          <label>
            退款金額 <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          </>}
          <label>
            {whole?'整單退款原因':'部分退款原因'} <input value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
        </fieldset>
      )}
      {saved && !mismatched && (
        <p>
          {saved.conflict ? '命令衝突（CONFLICT），請保留供核對。' : '退款結果未知（UNKNOWN），可重送原命令核對。'} {String(saved.body.amount)} 元。命令 {saved.body.commandId}
        </p>
      )}
      {(message || (receiptMessage && !denied)) && <p role="status">{message || receiptMessage}</p>}
      <button
        type="button"
        disabled={busy || mismatched || (recoveryOnly && (denied || options.isFetching || options.isError)) || saved?.conflict || (!saved && (options.isError || options.isFetching || !canPrepare(available)))}
        onClick={() => void submit()}
      >
        {mismatched && !receiptMessage ? '無法重送' : saved ? '重送原退款命令' : recoveryOnly ? '核對已結束' : whole?'確認整單退款':'登記部分退款'}
      </button>
    </section>
  );
}
