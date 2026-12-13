import { useEffect, useState } from 'react';
import { getPrinterStatus, PrinterType } from '../services/receiptService';

const LABELS: Record<PrinterType, string> = {
  usb: 'USB 印表機',
  fallback: '預覽與手動列印',
  unavailable: '無列印',
};

const COLORS: Record<PrinterType, string> = {
  usb: '#10B981',
  fallback: '#94A3B8',
  unavailable: '#EF4444',
};

export default function PrinterStatus() {
  const [status, setStatus] = useState<PrinterType>('fallback');

  useEffect(() => {
    getPrinterStatus().then(setStatus).catch(() => setStatus('fallback'));
  }, []);

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--text-muted)' }}>
      <span style={{ width: 7, height: 7, borderRadius: '50%', background: COLORS[status], display: 'inline-block', flexShrink: 0 }} />
      <span style={{ whiteSpace: 'nowrap' }}>{LABELS[status]}</span>
    </div>
  );
}
