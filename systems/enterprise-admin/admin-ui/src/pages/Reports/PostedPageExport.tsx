import { useLayoutEffect, useRef, useState } from 'react';
import { currentAuthGeneration } from '../../api/authSession';
import { getPostedPageWorkbook, type PostedReport } from '../../api/postedMargin';
import { saveBlob } from '../../api/requestLifecycle';
import { isReportAccessDenied } from '../../components/ReportReadNotice';

// One component instance per observation. Leaving the page or starting a
// refresh cancels the in-flight download, even if a transport ignores abort.
export default function PostedPageExport({ report, onDenied }: {
  report: PostedReport; onDenied: (restoreFocus: boolean) => void;
}) {
  const pending = useRef<AbortController | null>(null);
  const [state, setState] = useState<'idle' | 'fetching' | 'changed' | 'failed' | 'sent'>('idle');
  const { period, sort, page, total, limit, items } = report;
  const offset = (page - 1) * limit;
  useLayoutEffect(() => () => pending.current?.abort(), []);
  async function download(button: HTMLButtonElement) {
    if (pending.current || state === 'changed') return;
    const controller = new AbortController();
    pending.current = controller;
    const generation = currentAuthGeneration();
    const current = () => !controller.signal.aborted && generation === currentAuthGeneration();
    setState('fetching');
    try {
      const blob = await getPostedPageWorkbook(report, controller.signal);
      if (!current()) return;
      saveBlob(blob, `posted-margin-${period}-${sort}-p${page}.xlsx`);
      setState('sent');
    } catch (error) {
      if (!current()) return;
      if (isReportAccessDenied(error)) { onDenied(document.activeElement === button); return; }
      const status = (error as { response?: { status?: number } } | null)?.response?.status;
      setState(status === 409 ? 'changed' : 'failed');
    } finally {
      pending.current = null;
    }
  }
  return <div className="posted-margin__export">
    <div className="reader-toolbar">
      <button type="button" className="btn" onClick={event => void download(event.currentTarget)}
        aria-disabled={state === 'fetching' || state === 'changed'} aria-busy={state === 'fetching'}>匯出本頁 Excel</button>
      <span>第 {page} 頁，僅含第 {offset + 1} 至 {offset + items.length} 項商品。日結與摘要為全店合計，跨頁勿重複加總。</span>
    </div>
    <p role="status">
      {state === 'fetching' && '正在重新核對本頁與全店合計…'}
      {state === 'changed' && '報表已變動，未匯出。請先更新核對。'}
      {state === 'failed' && '無法匯出本頁，請重試。'}
      {state === 'sent' && `已送出下載要求，商品共 ${total} 項，檔案只含本頁 ${items.length} 項。`}
    </p>
  </div>;
}
