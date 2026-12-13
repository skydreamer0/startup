import { useRef, useState } from 'react';
import { correctionBody, type CorrectionBody } from '../../../../packages/contracts/src/v1/register';
import { storeDayApi } from '../../api/settlements';
import { useGuardedRead } from '../../hooks/useGuardedRead';
import { useAuth } from '../../hooks/authContext';
import { currentAuthGeneration } from '../../api/authSession';

interface Props {
  date: string;
  closeId: string;
  fingerprint: string;
  pending: Map<string, CorrectionBody>;
}

export default function CloseCorrections({ date, closeId, fingerprint, pending }: Props) {
  const { user, hasPermission } = useAuth();
  const generation = currentAuthGeneration();
  const canWrite = hasPermission('manage:shifts');
  const [show, setShow] = useState(false);
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [frozen, setFrozen] = useState(() => pending.get(closeId));
  const history = useGuardedRead({
    queryKey: ['closed-corrections', date, closeId, fingerprint, generation],
    enabled: show && hasPermission('read:shifts'),
    retry: false,
    queryFn: ({ signal }) => storeDayApi.history(date, closeId, fingerprint, signal),
  });

  function clearIntent() {
    pending.delete(closeId);
    setFrozen(undefined);
    setAmount('');
    setReference('');
    setReason('');
  }

  async function reload() {
    const fresh = await history.refetch();
    if (!frozen || fresh.isError || !fresh.data || currentAuthGeneration() !== generation) return;
    const entry = fresh.data.entries[frozen.expectedRevision];
    if (entry && frozen.closeId === fresh.data.closeId && frozen.fingerprint === fresh.data.fingerprint
        && entry.id === frozen.id && entry.userId === user?.id && entry.version.revision === frozen.expectedRevision + 1
        && entry.version.cashNet === frozen.correctedCashNet && entry.version.evidenceRef === frozen.evidenceRef
        && entry.reason === frozen.reason) {
      clearIntent();
      setMessage('已在更正紀錄中核對原送出內容。');
    } else {
      setMessage('尚未查到完全相符的更正紀錄。請核對原內容及負責人身分。');
    }
  }

  async function append() {
    if (!user || !canWrite || !history.data || history.isError || history.isFetching || sending.current
        || currentAuthGeneration() !== generation) return;
    sending.current = true;
    setBusy(true);
    setMessage('');
    try {
      const parsed = correctionBody.safeParse(frozen ?? {
        id: crypto.randomUUID(), expectedRevision: history.data.entries.length, closeId, fingerprint,
        correctedCashNet: amount, evidenceRef: reference, reason,
      });
      if (!parsed.success || parsed.data.closeId !== closeId || parsed.data.fingerprint !== fingerprint) {
        setMessage('請核對日結、金額、小數位數、憑據與更正原因。');
        return;
      }
      const original = parsed.data;
      pending.set(closeId, original);
      setFrozen(original);
      await storeDayApi.append(date, original);
      if (currentAuthGeneration() !== generation) return;
      clearIntent();
      setMessage('已確認更正，請核對最新紀錄。');
      await history.refetch();
    } catch {
      if (currentAuthGeneration() === generation) {
        setMessage('未確認更正。請重新讀取紀錄核對，或使用相同識別碼與內容重送。');
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const locked = busy || !!frozen;
  return <section>
    <button type="button" onClick={() => setShow(!show)} aria-expanded={show}>關帳後更正與稽核紀錄</button>
    {show && <>
      {history.isError ? <p role="alert">無法讀取更正紀錄</p> : history.data ? <>
        <p>原始日結現金淨額為 {history.data.originalCashNet} 元，更正後為 {history.data.amendedCashNet} 元。本紀錄不改動原單、退款或庫存。</p>
        <ol>{history.data.entries.map(e =>
          <li key={e.id}>第 {e.version.revision} 次更正由 {e.oldValue} 改為 {e.version.cashNet} 元，{e.reason}（憑據 {e.version.evidenceRef}、核准人 {e.userId}）</li>
        )}</ol>
        {canWrite && <>
          <label>實核現金淨額（元，可為負）
            <input disabled={locked} value={frozen?.correctedCashNet ?? amount} onChange={event => setAmount(event.target.value)} />
          </label>
          <label>憑據編號
            <input disabled={locked} maxLength={120} value={frozen?.evidenceRef ?? reference} onChange={event => setReference(event.target.value)} />
          </label>
          <label>更正原因
            <input disabled={locked} maxLength={300} value={frozen?.reason ?? reason} onChange={event => setReason(event.target.value)} />
          </label>
          <button type="button" disabled={busy || history.isFetching || (!frozen && (!amount || !reference.trim() || !reason.trim()))}
            onClick={append}>{frozen ? '以原識別碼重送更正' : '負責人核准並附加更正'}</button>
        </>}
        <p role="status">{message || (frozen ? '原更正尚未確認，請先核對紀錄。' : '')}</p>
      </> : <p>讀取中…</p>}
      <button type="button" disabled={busy || history.isFetching} onClick={reload}>重新讀取</button>
    </>}
  </section>;
}
