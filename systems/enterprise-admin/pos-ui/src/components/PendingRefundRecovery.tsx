import { useEffect, useRef, useState } from 'react';
import { posApi, type PosOrderSummary } from '../api/pos';
import { useCheckoutRecoveryStore } from '../store/checkoutRecoveryStore';
import { readScopedRefunds } from './partialRefundIntent';

export default function PendingRefundRecovery({ scope, onOpen }: {
  scope: string;
  onOpen: (order: PosOrderSummary, recoveryIntentSnapshot: string) => void;
}) {
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const { intents, unreadable } = readScopedRefunds(scope);

  useEffect(() => {
    const cancel = () => active.current?.abort();
    const remove = useCheckoutRecoveryStore.subscribe((next, previous) => {
      if (next.scope !== previous.scope) cancel();
    });
    return () => { cancel(); remove(); };
  }, [scope]);

  async function load(entry: (typeof intents)[number]) {
    if (active.current || useCheckoutRecoveryStore.getState().scope !== scope) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setMessage('');
    try {
      // The order-detail permission/tenant boundary is server-owned. Never
      // infer access from a local record or cache the returned order.
      const snapshot = JSON.stringify(entry.intent);
      const token = localStorage.getItem('pos_accessToken');
      const response = await posApi.getOrderById(entry.orderId, controller.signal);
      if (controller.signal.aborted || useCheckoutRecoveryStore.getState().scope !== scope ||
          token !== localStorage.getItem('pos_accessToken')) return;
      const fresh = readScopedRefunds(scope).intents.find(item => item.orderId === entry.orderId);
      if (!fresh || JSON.stringify(fresh.intent) !== snapshot) {
        setMessage('原退款命令已變更。請重新核對待處理退款。');
        return;
      }
      if (response.data.success !== true || response.data.data?.id !== entry.orderId) throw new Error();
      onOpen(response.data.data, snapshot);
    } catch {
      if (!controller.signal.aborted && useCheckoutRecoveryStore.getState().scope === scope)
        setMessage('無法讀取原訂單。原退款命令已保留，請確認權限後再核對。');
    } finally {
      if (active.current === controller) {
        active.current = null;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
  }

  if (!intents.length && !unreadable) return null;
  return (
    <section aria-label="待核對退款" aria-busy={busy}>
      <p>待核對退款不受今日或班別篩選限制。讀取原訂單不會送出退款。</p>
      {intents.map((entry, i) => (
        <button key={entry.orderId} type="button" disabled={busy} onClick={() => void load(entry)}>
          核對原退款 {i + 1}
        </button>
      ))}
      {unreadable && <p role="alert">部分退款紀錄無法讀取，請先保留本分頁。</p>}
      {message && <p role="alert">{message}</p>}
    </section>
  );
}
