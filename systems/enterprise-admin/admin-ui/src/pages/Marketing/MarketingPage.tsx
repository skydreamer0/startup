import { useEffect, useState, type FormEvent } from 'react';
import PlanGate from '../../components/PlanGate';
import { lineApi, type LineSegment, type MessageBroadcast } from '../../api/line';
import { useReaderSession } from '../../hooks/useReaderSession';
import { useGuardedRead } from '../../hooks/useGuardedRead';
import { isReportAccessDenied } from '../../components/ReportReadNotice';
import { UnkeyedReviewNotice, unkeyedResultUnknown, useUnkeyedReview } from '../../hooks/useUnkeyedReview';
import { broadcastBody } from '../../../../packages/contracts/src/v1/customer';

const SEGMENT_OPTIONS: { value: LineSegment; label: string }[] = [
    { value: 'all', label: '全部已綁定客戶' },
    { value: 'vip', label: 'VIP（高消費 + 多次回購）' },
    { value: 'first_time', label: '首購客戶' },
    { value: 'at_risk', label: '流失風險客戶（90 天未互動）' },
];

const STATUS_BADGE: Record<string, string> = {
    sent: 'badge-success',
    partial: 'badge-warning',
    failed: 'badge-danger',
    pending: 'badge-info',
};

function accepted(row: MessageBroadcast) {
    return row.status === 'sent' && row.sentCount > 0 && row.sentAt !== null;
}

function reviewReason(row: MessageBroadcast) {
    if (accepted(row)) return '';
    if (row.sentCount > 0) {
        const mismatch = row.status !== 'partial' || row.sentAt === null;
        return `${mismatch ? '狀態與確認紀錄不一致。' : ''}部分已確認（${row.sentCount} 則），其餘待核對，請勿整批重送。`;
    }
    return row.status === 'pending' ? '處理中，請勿重送。' : '尚無已確認的筆數，無法判定是否送達，請勿重送。';
}

function MarketingPageInner({ scope, reader }: { scope: string; reader: string }) {
    const [segment, setSegment] = useState<LineSegment>('all');
    const [title, setTitle] = useState('');
    const [content, setContent] = useState('');
    const [feedback, setFeedback] = useState<string | null>(null);
    const [writeDenied, setWriteDenied] = useState(false);
    const broadcastsQuery = useGuardedRead({
        queryKey: ['line', 'broadcasts', scope],
        queryFn: lineApi.listBroadcasts,
        retry: false,
        gcTime: 0,
    });
    const denied = writeDenied || isReportAccessDenied(broadcastsQuery.error);
    const visible = !denied && broadcastsQuery.isSuccess && !broadcastsQuery.isError && !broadcastsQuery.isFetching;
    const review = useUnkeyedReview('推播歷史', scope, denied);
    const blocked = review.blocked || !visible;

    function clearDraft() {
        setTitle('');
        setContent('');
        setFeedback(null);
    }
    useEffect(() => {
        if (denied) clearDraft();
    }, [denied]);

    async function retryRead() {
        const result = await broadcastsQuery.refetch();
        if (result.isSuccess && review.active.current) setWriteDenied(false);
    }

    async function handleSubmit(e: FormEvent) {
        e.preventDefault();
        if (blocked) return;
        const input = broadcastBody.safeParse({ segment, title: title.trim(), content: content.trim() });
        if (!input.success) {
            setFeedback('請確認標題、內容與受眾。');
            return;
        }
        if (!review.begin()) return;
        setFeedback(null);
        try {
            const result = await lineApi.broadcast(input.data);
            const matches = result.createdBy === reader;
            const complete = matches && accepted(result);
            if (!review.settle(!complete)) return;
            if (!complete) {
                setFeedback(matches ? reviewReason(result) : '回條與原操作人員不符，請核對推播紀錄。');
                return;
            }
            clearDraft();
            setFeedback(`LINE 已接受 ${result.sentCount} 則推播，實際送達情形需另行確認。`);
            void broadcastsQuery.refetch();
        } catch (err) {
            const unknown = unkeyedResultUnknown(err);
            if (!review.settle(unknown)) return;
            if (isReportAccessDenied(err)) setWriteDenied(true);
            else setFeedback(unknown ? '未取得可確認的推播回條，請先查核紀錄。' : '推播要求遭拒，請確認輸入與權限。');
        }
    }

    return (
        <div>
            <header className="page-header">
                <div>
                    <h1 className="page-title">LINE 推播</h1>
                    <p className="page-subtitle">向特定客群發送 LINE 訊息，提升再購率與互動。</p>
                </div>
            </header>

            {/* Compose form */}
            {!denied && <div className="card section-card" style={{ marginBottom: 28 }}>
                <h3 className="section-title">
                    <span className="section-icon">📣</span> 新增推播
                </h3>
                <form onSubmit={handleSubmit} className="space-y-16">
                    <div>
                        <label className="label" htmlFor="line-segment">目標客群</label>
                        <select
                            id="line-segment"
                            disabled={review.blocked}
                            className="input-field"
                            value={segment}
                            onChange={(e) => setSegment(e.target.value as LineSegment)}
                        >
                            {SEGMENT_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>{opt.label}</option>
                            ))}
                        </select>
                    </div>

                    <div>
                        <label className="label" htmlFor="line-title">標題</label>
                        <input
                            id="line-title"
                            disabled={review.blocked}
                            className="input-field"
                            type="text"
                            maxLength={60}
                            value={title}
                            onChange={(e) => setTitle(e.target.value)}
                            placeholder="例：本週 VIP 限定優惠"
                        />
                    </div>

                    <div>
                        <label className="label" htmlFor="line-content">訊息內容</label>
                        <textarea
                            id="line-content"
                            disabled={review.blocked}
                            className="input-field"
                            rows={5}
                            maxLength={1000}
                            value={content}
                            onChange={(e) => setContent(e.target.value)}
                            placeholder="輸入要推播給客戶的訊息……"
                        />
                    </div>

                    <div className="flex gap-12" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
                        <button
                            type="submit"
                            className="btn btn-primary"
                            disabled={blocked}
                        >
                            {review.notice.phase === 'sending' ? '送出中…' : '送出推播'}
                        </button>
                        {feedback && <p role={review.uncertain ? 'alert' : 'status'}>{feedback}</p>}
                    </div>
                </form>
            </div>}
            <UnkeyedReviewNotice {...review.notice} key={String(denied)} action="推播"
                hint="僅顯示最近 20 筆。清單沒有紀錄仍可能已送出，請先核對 LINE 端，避免重複通知。"
                acknowledgement="已核對推播，清除原稿另建新訊息" onAcknowledged={clearDraft}
                canReview={!denied} fetching={broadcastsQuery.isFetching}
                reload={broadcastsQuery.refetch} visibleAt={visible ? broadcastsQuery.dataUpdatedAt : undefined} />

            {/* History */}
            <div className="card section-card">
                <h3 className="section-title">
                    <span className="section-icon">📜</span> 推播歷史
                </h3>
                {denied || broadcastsQuery.isError ? (
                    <div role="alert">
                        <p>{denied ? '推播存取被拒絕，請確認權限。' : '推播歷史讀取失敗，無法確認送出結果。'}</p>
                        <button className="btn btn-ghost" type="button" disabled={broadcastsQuery.isFetching} onClick={retryRead}>重新查詢推播歷史</button>
                    </div>
                ) : !visible ? (
                    <p role="status">正在讀取推播歷史…</p>
                ) : (
                    <div className="table-container">
                        <table className="table">
                            <thead>
                                <tr>
                                    <th>客群</th>
                                    <th>標題</th>
                                    <th style={{ textAlign: 'right' }}>已確認數</th>
                                    <th>狀態</th>
                                    <th>送出時間</th>
                                </tr>
                            </thead>
                            <tbody>
                                {broadcastsQuery.data?.data.map((b) => (
                                    <tr key={b.id}>
                                        <td>{SEGMENT_OPTIONS.find((s) => s.value === b.targetSegment)?.label ?? b.targetSegment}</td>
                                        <td>
                                            <div className="font-semibold">{b.title}</div>
                                            <div className="text-sm text-muted" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 280 }}>
                                                {b.content}
                                            </div>
                                        </td>
                                        <td style={{ textAlign: 'right', fontFamily: 'monospace' }}>{b.sentCount}</td>
                                        <td>
                                            <span className={`badge ${!accepted(b) && b.status === 'sent' ? 'badge-warning' : STATUS_BADGE[b.status]}`}>
                                                {b.status.toUpperCase()}
                                            </span>
                                            {!accepted(b) && <p style={{ whiteSpace: 'normal' }}>{reviewReason(b)}</p>}
                                        </td>
                                        <td>{b.sentAt ? new Date(b.sentAt).toLocaleString() : '—'}</td>
                                    </tr>
                                ))}
                                {broadcastsQuery.data?.data.length === 0 && (
                                    <tr>
                                        <td colSpan={5}>
                                            <div className="empty-state">
                                                <div className="empty-state-icon">📭</div>
                                                <div className="empty-state-title">尚無推播紀錄</div>
                                                <div className="empty-state-text">送出第一則推播後，這裡會顯示歷史紀錄。</div>
                                            </div>
                                        </td>
                                    </tr>
                                )}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
        </div>
    );
}

export default function MarketingPage() {
    const { user, loading, scope } = useReaderSession();
    if (loading) return <p role="status">確認登入中…</p>;
    if (!user?.permissions.includes('manage:marketing')) return <p role="alert">無法讀取推播歷史，請確認權限。</p>;
    return (
        <PlanGate plan="pro">
            <MarketingPageInner key={scope} scope={scope} reader={user.id} />
        </PlanGate>
    );
}
