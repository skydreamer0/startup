import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import api from '../api/client';
import type { PosOrderSummary } from '../api/pos';
import { refundOptionsResponse, refundCommandResponse } from '../../../packages/contracts/src/v2/refund';
import { freezePost, readPendingPost, finishPost } from '../../../packages/contracts/src/v2/browser-command';

const path = '/pos/refund-commands';
const paths = [path];
export default function PartialRefundForm({ order, scope }: { order: PosOrderSummary; scope: string }) {
  const key = JSON.stringify(['partial-refund-v2', scope, order.id]);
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
    setBusy(true);
    try {
      let intent = readPendingPost(key, paths);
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
        receipt.result.orderId !== order.id ||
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
        '已登記退款 ' + receipt.result.amount + ' 元，可退款餘額 ' + receipt.result.remainingAmount + ' 元。',
      );
      await options.refetch();
    } catch (error) {
      const response = (
        error as { response?: { status: number; data?: { error?: { code?: string; message?: string } } } }
      ).response;
      // Validation before the first send definitively rejects this payload. After a transport
      // failure, authorization can change; keep the frozen command for original-scope recovery.
      if (response && ((!saved && [400,401,403,404,422].includes(response.status)) ||
        (response.status === 409 && /^(?:STALE_REVISION|REFUND_AMOUNT_EXCEEDED|REFUND_QUANTITY_EXCEEDED|REFUND_ALLOCATION_MISMATCH|REFUND_SOURCE_MISMATCH|REFUND_INELIGIBLE|REFUND_POLICY_UNAVAILABLE)$/.test(response.data?.error?.code ?? '')))) {
        const intent = readPendingPost(key, paths);
        if (intent) finishPost(key, intent);
        void options.refetch();
      }
      setMessage(response?.data?.error?.message ?? '退款尚未確認，請核對並使用同一命令重送。');
    } finally {
      posting.current = false;
      setBusy(false);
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
          待確認的退款 {String(saved.body.amount)} 元。命令 {saved.body.commandId}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      <button
        type="button"
        disabled={busy || (!saved && !(line && payment && amount && qty && reason.trim()))}
        onClick={() => void submit()}
      >
        {saved ? '重送原退款命令' : '登記部分退款'}
      </button>
    </section>
  );
}
