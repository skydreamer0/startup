import { useLayoutEffect, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { checkoutAccessLost } from '../api/requestLifecycle';
import { useCartStore } from '../store/cartStore';
import { useCheckoutRecoveryStore } from '../store/checkoutRecoveryStore';

const login = 'pos_accessToken';
function currentLogin() {
  try { return localStorage.getItem(login); } catch { return undefined; }
}

/** Lock this page until a fresh checkout context can establish the next identity. */
export default function CheckoutIdentityBoundary({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const [initial] = useState(currentLogin);
  const [locked, setLocked] = useState(initial === undefined);

  useLayoutEffect(() => {
    if (locked) {
      // The previous tree (including receipts, membership lookup, scanner and
      // customer display) is gone. Preserve per-cashier durable intents.
      client.clear();
      return;
    }
    let active = true;
    const detach = () => {
      if (!active) return;
      active = false;
      setLocked(true);
      // Invalidate late results before waiting for React's effect cleanups.
      useCheckoutRecoveryStore.setState({ scope: null, pending: null });
      useCartStore.setState(state => ({
        ...useCartStore.getInitialState(), draftRevision: state.draftRevision + 1,
      }));
    };
    const check = () => { if (currentLogin() !== initial) detach(); };
    const changed = (event: StorageEvent) => {
      // A -> B -> A must not revive an old request, even if the current value matches.
      if (event.key === null || event.key === login) detach();
    };
    window.addEventListener(checkoutAccessLost, detach);
    window.addEventListener('storage', changed);
    window.addEventListener('focus', check);
    window.addEventListener('pageshow', check);
    document.addEventListener('visibilitychange', check);
    check();
    return () => {
      active = false;
      window.removeEventListener(checkoutAccessLost, detach);
      window.removeEventListener('storage', changed);
      window.removeEventListener('focus', check);
      window.removeEventListener('pageshow', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [client, initial, locked]);

  if (!locked) return children;
  return (
    <main className="pos-category-status" style={{ margin: '12vh auto', maxWidth: 520, padding: 24 }}>
      <div role="alert">
        <h1>請重新確認登入身分</h1>
        <p>此頁已停止結帳。如有未確認的交易，請由原收銀員登入後查回，避免重複收款。</p>
        <p>若瀏覽器已清除交易紀錄，請交由管理員核對原訂單與收款，勿重新結帳。</p>
      </div>
      <button type="button" style={{ minHeight: 48, padding: '0 16px' }} onClick={() => window.location.reload()}>
        重新載入收銀台
      </button>
    </main>
  );
}
