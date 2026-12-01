import { useEffect, useState } from 'react';
import { hasLegacyPendingCheckout } from '../services/offlineQueue';

export default function LegacyCheckoutNotice() {
  const [status, setStatus] = useState<'checking' | 'empty' | 'review' | 'error'>('checking');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    hasLegacyPendingCheckout().then(pending => {
      if (active) setStatus(pending ? 'review' : 'empty');
    }).catch(() => { if (active) setStatus('error'); });
    return () => { active = false; };
  }, [attempt]);

  if (status === 'checking' || status === 'empty') return null;
  return (
    <aside className="pos-legacy-checkout-notice" aria-label="舊版交易核對">
      {status === 'review'
        ? '本機留有舊版待核對交易。請保留裝置資料，由原經手人與管理員核對當班訂單及付款紀錄。'
        : <>無法讀取本機舊版交易。<button type="button" onClick={() => { setStatus('checking'); setAttempt(value => value + 1); }}>重新檢查本機紀錄</button></>}
    </aside>
  );
}
