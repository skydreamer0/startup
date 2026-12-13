import { useEffect, useRef, useState } from 'react';
import { useCheckoutRecoveryStore } from '../store/checkoutRecoveryStore';
import { posCommandFailure } from '../../../packages/contracts/src/v2/pos-command-error';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { readRefundCommandV2, readRefundOptionsV2, registerRefundV2 } from '../api/contract-client.generated';
import type { PosOrderSummary } from '../api/pos';
import { refundBody, refundFields, readMatchingRefund, readRefundOptions } from '../../../packages/contracts/src/v2/refund';
import { freezePost, readPendingPost, finishPost, recordPostFailure, type PendingPost } from '../../../packages/contracts/src/v2/browser-command';

import { readRefundSnapshot, refundKey, refundPath as path, refundPaths as paths } from './partialRefundIntent';

type RefundOptions = ReturnType<typeof readRefundOptions>['data'];

class RefundFormNotice extends Error {}

function currentLogin() {
  try { return localStorage.getItem('pos_accessToken'); } catch { return null; }
}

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
  const login = useRef(currentLogin());
  const activeLookup = useRef<AbortController | null>(null);
  const [sessionLost, setSessionLost] = useState(false);
  const ownsSession = () => !!login.current && login.current === currentLogin()
    && useCheckoutRecoveryStore.getState().scope === scope;
  useEffect(() => {
    login.current = currentLogin();
    const expire = () => {
      login.current = null;
      activeLookup.current?.abort();
      setSessionLost(true);
    };
    const unsubscribe = useCheckoutRecoveryStore.subscribe((next, previous) => {
      if (next.scope !== previous.scope) expire();
    });
    const changed = (event: StorageEvent) => {
      if (!event.key || event.key === 'pos_accessToken') expire();
    };
    window.addEventListener('storage', changed);
    return () => {
      unsubscribe();
      window.removeEventListener('storage', changed);
      login.current = null;
      activeLookup.current?.abort();
    };
  }, [scope]);
  const queryKey = ['refund-options', scope, order.id] as const;
  const options = useQuery<RefundOptions | null>({
    queryKey,
    retry: false,
    enabled: !sessionLost && ownsSession(),
    queryFn: async ({ signal }) => {
      try {
        const response = await readRefundOptionsV2({ orderId: order.id }, { signal });
        if (signal.aborted || !ownsSession()) throw new Error('Refund session changed');
        if (response.status !== 200) throw { response: { status: response.status } };
        return readRefundOptions(response.data, order.id, order.financePolicyVersion).data;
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
  const available = denied || options.isError ? undefined : options.data;
  const [line, setLine] = useState(''),
    [payment, setPayment] = useState(''),
    [amount, setAmount] = useState(''),
    [qty, setQty] = useState(''),
    [reason, setReason] = useState('');
  const [message, setMessage] = useState(''),
    [receiptMessage, setReceiptMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const [whole,setWhole] = useState(startWhole);
  // readRefundOptions accepts only canonical non-negative decimal strings.
  const hasBalance = (value: string) => value !== '0';
  const fullAnchor = (d?: RefundOptions | null) =>
    d?.lines.find(l => hasBalance(l.remainingAmount) && l.remainingQuantity !== '0');
  function forgetInactiveOrderLists() {
    // A POST can commit even when its reply is lost. Do not reopen the
    // cashier's ten-second snapshot. Never refetch another user's orders.
    client.removeQueries({ queryKey: ['pos-today-orders', scope], type: 'inactive' });
  }
  const posting = useRef(false);
  const [mismatch, setMismatch] = useState(false);
  function forgetOptions() {
    void client.cancelQueries({ queryKey, exact: true });
    client.setQueryData(queryKey, null);
  }
  const canPrepare = (data?: RefundOptions | null) => whole ? Boolean(data?.policyVersion.startsWith("RC1:") && data.payments.length===1 && hasBalance(data.remainingAmount) && fullAnchor(data) && reason.trim()) : Boolean(
    data && hasBalance(data.remainingAmount) &&
    data.lines.some(item => item.orderItemId === line && hasBalance(item.remainingAmount) && item.remainingQuantity !== '0') &&
    data.payments.some(item => item.paymentId === payment && hasBalance(item.remainingAmount)) &&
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
  // A read never consumes the intent. The receipt omits the original reason
  // and the browser does not own the store-bound server digest. A cashier may
  // separately replay the exact frozen POST to verify that digest on the server.
  async function lookup() {
    if (posting.current || !saved || saved.conflict || !matchesSelectedIntent(saved)) return;
    if (!ownsSession()) { setSessionLost(true); return; }
    const expected = JSON.stringify(saved);
    if (readRefundSnapshot(scope, order.id) !== expected || !refundBody.safeParse(saved.body).success) {
      setMessage('原退款命令已變更或無法讀取，請保留原紀錄。');
      return;
    }
    posting.current = true;
    const controller = new AbortController();
    activeLookup.current = controller;
    setBusy(true);
    onPendingChange?.(true);
    setMessage('查回中，未送出退款。');
    try {
      const response = await readRefundCommandV2({ commandId: saved.body.commandId }, {
        signal: controller.signal, timeout: 10_000, headers: { 'Cache-Control': 'no-store' },
      });
      if (controller.signal.aborted || !ownsSession()) { setSessionLost(true); return; }
      if (readRefundSnapshot(scope, order.id) !== expected) {
        setMessage('原退款命令已變更，請重新核對。');
        return;
      }
      if (response.status !== 200) throw new Error('Unexpected lookup status');
      try {
        const result = readMatchingRefund(response.data, saved.body, order.id);
        if (result.status === 'SUCCEEDED') forgetInactiveOrderLists();
        setMismatch(false);
        setMessage(result.status === 'UNKNOWN'
          ? '尚未查到退款紀錄（UNKNOWN）。原命令已保留，請勿另開退款。'
          : '查到同鍵紀錄，明細相符。查回無法比對全部內容，請重送原退款命令核對。');
      } catch {
        setMismatch(true);
        setMessage('查回結果與原退款命令無法核對。請保留紀錄，由主管確認。');
      }
    } catch (error) {
      if (isAccessDenied(error)) forgetOptions();
      if (!ownsSession()) setSessionLost(true);
      else setMessage('未能查回原退款。原命令已保留，未送出退款。');
    } finally {
      activeLookup.current = null;
      posting.current = false;
      setBusy(false);
      onPendingChange?.(false);
    }
  }
  async function submit() {
    if (posting.current || mismatch) return;
    if (!ownsSession()) { setSessionLost(true); return; }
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
        throw new RefundFormNotice('原退款命令已變更，無法從核對視窗另開退款。');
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
          throw new RefundFormNotice('請完成退款資料');
        const fields = {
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
        };
        if (!refundFields.safeParse(fields).success) throw new RefundFormNotice('請核對退款數量、金額格式與原因。');
        intent = freezePost(key, paths, path, fields);
        onSnapshotChange(JSON.stringify(intent));
      }
      if (!refundBody.safeParse(intent.body).success) {
        setMessage('原退款命令格式無法核對，已保留且未送出。');
        return;
      }
      forgetInactiveOrderLists();
      const response = await registerRefundV2(intent.body);
      if (!ownsSession()) { setSessionLost(true); return; }
      if (response.status !== 201) throw new Error('Unexpected refund status');
      const receipt = readMatchingRefund(response.data, intent.body, order.id);
      if (receipt.status !== 'SUCCEEDED') throw new Error('Unknown refund');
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
        if (isAccessDenied(error)) forgetOptions();
        if (!ownsSession()) { setSessionLost(true); return; }
        const original = JSON.stringify(intent);
        const before = readRefundSnapshot(scope, order.id);
        setMessage(recordPostFailure(key, intent, replay, { response: posCommandFailure(error, intent) }));
        // Only learn a transition performed on the same frozen envelope by
        // recordPostFailure, never a removal or edit made before this handler.
        if (!recoveryOnly && before === original) {
          const after = readRefundSnapshot(scope, order.id);
          if (after === null || after === JSON.stringify({ ...intent, conflict: true })) onSnapshotChange(after);
        }
        void options.refetch();
      } else {
        setMessage(error instanceof RefundFormNotice ? error.message : '無法讀取或保存退款命令，請保留紀錄。');
      }
    } finally {
      posting.current = false;
      setBusy(false);
      onPendingChange?.(false);
    }
  }
  if (sessionLost || !ownsSession()) return <p role="alert">登入身分已變更，請重新登入並核對原命令。</p>;
  if (unreadable) return <p role="alert">無法讀取已保存的退款命令，請保留本分頁供核對。</p>;
  const mismatched = !matchesSelectedIntent(saved);
  if (mismatched && !receiptMessage && !message) return <p role="alert">原退款命令已變更，無法從核對視窗另開退款。</p>;
  const stored = saved && refundBody.safeParse(saved.body);
  const locked = busy || intentSnapshot !== null;
  return (
    <section className="pos-refund-form" aria-label="部分退款">
      {(options.isError || denied) && (
        <>
          <p role="alert">{denied ? '退款資料存取被拒絕，不顯示先前資料。' : '這筆訂單目前無法載入可退款資料。'}</p>
          <button type="button" disabled={busy || options.isFetching} onClick={() => void options.refetch({ cancelRefetch: false })}>
            重試讀取退款資料
          </button>
        </>
      )}
      {available && (
        <fieldset disabled={locked || !hasBalance(available.remainingAmount)}>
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
          {saved.conflict ? '命令衝突（CONFLICT），請保留供核對。' : '退款結果未知（UNKNOWN），請核對原命令。'}{' '}
          {stored?.success ? stored.data.amount + ' 元。' : '金額待核對。'}命令 {saved.body.commandId}
        </p>
      )}
      {(message || (receiptMessage && !denied)) && <p role="status">{message || receiptMessage}</p>}
      {saved && !saved.conflict && !mismatched && (
        <button type="button" disabled={busy || denied} onClick={() => void lookup()}>查回原退款</button>
      )}
      <button
        type="button"
        disabled={busy || mismatch || mismatched || denied || (recoveryOnly && (denied || options.isFetching || options.isError)) || saved?.conflict || (!saved && (options.isError || options.isFetching || !canPrepare(available)))}
        onClick={() => void submit()}
      >
        {mismatched && !receiptMessage ? '無法重送' : saved ? '重送原退款命令' : recoveryOnly ? '核對已結束' : whole?'確認整單退款':'登記部分退款'}
      </button>
    </section>
  );
}
