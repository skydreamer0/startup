import { useEffect, useState } from 'react';

export default function OfflineStatus() {
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const handleOnline = () => setOnline(true);
    const handleOffline = () => setOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
      <span style={{ width: 8, height: 8, borderRadius: '50%', background: online ? '#10B981' : '#F59E0B', flexShrink: 0 }} />
      <span style={{ color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>{online ? '連線中' : '離線中'}</span>
    </div>
  );
}
