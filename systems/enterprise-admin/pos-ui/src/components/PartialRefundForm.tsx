import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import api from '../api/client';
import type { PosOrderSummary } from '../api/pos';
import { refundOptionsResponse, refundCommandResponse } from '../../../packages/contracts/src/v2/refund';
import { freezePost, readPendingPost, finishPost, recordPostFailure, type PendingPost } from '../../../packages/contracts/src/v2/browser-command';

import { refundKey, refundPath as path, refundPaths as paths } from './partialRefundIntent';

export default function PartialRefundForm({ order, scope, onPendingChange }: { order: PosOrderSummary; scope: string; onPendingChange?: (pending: boolean) => void }) {
  const key = refundKey(scope, order.id);
  const options = useQuery({
    queryKey: ['refund-options', scope, order.id],
    retry: false,
    queryFn: async ({ signal }) =>
      refundOptionsResponse.parse((await api.get('/pos/orders/' + encodeURIComponent(order.id) + '/refund-options', { signal })).data).data,
  });
  const [line, setLine] = useState(''),
    [payment, setPayment] = useState(''),
    [amount, setAmount] = useState(''),
    [qty, setQty] = useState(''),
    [reason, setReason] = useState('');
  const [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const posting = useRef(false);
  let saved: ReturnType<typeof readPendingPost> = null,
    unreadable = false;
  try {
    saved = readPendingPost(key, paths);
  } catch {
    unreadable = true;
  }
  async function submit() {
    if (posting.current) return;
    posting.current = true;
    onPendingChange?.(true);
    setBusy(true);
    let intent: PendingPost | null = null;
    let replay = false;
    try {
      intent = readPendingPost(key, paths);
      if (intent?.conflict) return;
      replay = !!intent;
      if (!intent) {
        if (
          !options.data ||
          options.data.orderId !== order.id ||
          !line ||
          !payment ||
          !amount ||
          !qty ||
          !reason.trim()
        )
          throw new Error('請完成退款資料');
        intent = freezePost(key, paths, path, {
          payloadVersion: 2,
          expectedRevision: options.data.revision,
          orderId: order.id,
          orderItemId: line,
          paymentId: payment,
          amount,
          quantity: qty,
          reason: reason.trim(),
          policyVersion: options.data.policyVersion,
        });
      }
      const receipt = refundCommandResponse.parse((await api.post(path, intent.body)).data).data;
      if (
        receipt.status !== 'SUCCEEDED' || receipt.commandId !== intent.body.commandId ||
        receipt.result.orderId !== order.id || receipt.result.orderId !== intent.body.orderId ||
        receipt.result.policyVersion !== intent.body.policyVersion ||
        typeof intent.body.expectedRevision !== 'number' || receipt.result.revision !== intent.body.expectedRevision + 1 ||
        receipt.result.amount !== intent.body.amount ||
        receipt.result.quantity !== intent.body.quantity ||
        receipt.result.orderItemId !== intent.body.orderItemId ||
        receipt.result.paymentId !== intent.body.paymentId
      )
        throw new Error('退款收據不一致');
      finishPost(key, intent);
      setAmount('');
      setQty('');
      setLine('');
      setPayment('');
      setReason('');
      setMessage(
        '已登記退款 ' + receipt.result.amount + ' 元，可退款餘額 ' + receipt.result.remainingAmount +
        ' 元。退款營業日 ' + receipt.result.businessDate + '，退款紀錄 ' + receipt.result.refundId + '。',
      );
      void options.refetch();
    } catch (error) {
      if (intent) {
        setMessage(recordPostFailure(key, intent, replay, error));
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
  const locked = busy || Boolean(saved);
  return (
    <section aria-label="部分退款">
      {options.isError && <p role="alert">這筆訂單目前無法載入可退款資料。</p>}
      {options.data && (
        <fieldset disabled={locked}>
          <p>
            可退款餘額 {options.data.remainingAmount} {options.data.currency}
          </p>
          <label>
            商品明細{' '}
            <select aria-label="商品明細" value={line} onChange={(e) => setLine(e.target.value)}>
              <option value="">選擇明細</option>
              {options.data.lines.map((l) => (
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
              {options.data.payments.map((p) => (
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
          <label>
            部分退款原因 <input value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
        </fieldset>
      )}
      {saved && (
        <p>
          {saved.conflict ? '命令衝突（CONFLICT），請保留供核對。' : '退款結果未知（UNKNOWN），可重送原命令核對。'} {String(saved.body.amount)} 元。命令 {saved.body.commandId}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      <button
        type="button"
        disabled={busy || saved?.conflict || (!saved && !(line && payment && amount && qty && reason.trim()))}
        onClick={() => void submit()}
      >
        {saved ? '重送原退款命令' : '登記部分退款'}
      </button>
    </section>
  );
}
