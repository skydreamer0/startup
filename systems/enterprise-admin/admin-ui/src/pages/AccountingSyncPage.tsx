import { useEffect, useState } from 'react';
import { accountingApi } from '../api/accounting';
import PlanGate from '../components/PlanGate';
import { useReaderSession } from '../hooks/useReaderSession';
import { useGuardedRead } from '../hooks/useGuardedRead';
import { isReportAccessDenied } from '../components/ReportReadNotice';
import { UnkeyedReviewNotice, unkeyedResultUnknown, useUnkeyedReview } from '../hooks/useUnkeyedReview';
import { simulationId, syncOrderParams } from '../../../packages/contracts/src/v1/customer';

function AccountingSyncPageInner({ scope, canManage }: { scope: string; canManage: boolean }) {
    const [orderId, setOrderId] = useState('');
    const [feedback, setFeedback] = useState('');
    const [writeDenied, setWriteDenied] = useState(false);
    const [simulationUnavailable, setSimulationUnavailable] = useState(false);
    const providerRead = useGuardedRead({
        queryKey: ['accounting', 'provider', scope],
        queryFn: accountingApi.getProviderInfo, retry: false, gcTime: 0,
    });
    const statusRead = useGuardedRead({
        queryKey: ['accounting', 'sync-status', scope],
        queryFn: () => accountingApi.getSyncStatus({ limit: 50 }), retry: false, gcTime: 0,
    });

    const denied = writeDenied || isReportAccessDenied(providerRead.error) || isReportAccessDenied(statusRead.error);
    const failed = denied || statusRead.isError;
    const fetching = providerRead.isFetching || statusRead.isFetching;
    const visible = !failed && !fetching && statusRead.isSuccess;
    const provider = visible && providerRead.isSuccess && !providerRead.isError ? providerRead.data : undefined;
    const logs = visible ? statusRead.data?.data : undefined;
    const review = useUnkeyedReview('拋轉紀錄', scope, denied);
    const verified = provider?.name === 'mock' && provider.configured && provider.simulationVerified === true && !simulationUnavailable;
    const canSimulate = canManage && verified && !!logs;
    const blocked = !canSimulate || review.blocked;

    function clearDraft() {
        setOrderId('');
        setFeedback('');
    }
    useEffect(() => {
        if (denied) clearDraft();
    }, [denied]);

    async function reload() {
        const [configuration, history] = await Promise.all([
            providerRead.refetch({ throwOnError: true }), statusRead.refetch({ throwOnError: true }),
        ]);
        if (!configuration.isSuccess || configuration.fetchStatus !== 'idle') throw new Error('無法確認提供者');
        return history;
    }
    async function retryRead() {
        try {
            const result = await reload();
            if (result.isSuccess && review.active.current) {
                setWriteDenied(false);
                if (simulationUnavailable) setFeedback('');
                setSimulationUnavailable(false);
            }
        } catch {
            // Query errors are displayed below. Never retry the original POST.
        }
    }

    async function handleSync(e: React.FormEvent) {
        e.preventDefault();
        if (blocked || !provider) return;
        const input = syncOrderParams.safeParse({ orderId: orderId.trim() });
        if (!input.success) {
            setFeedback('請確認訂單 ID 格式。');
            return;
        }
        if (!review.begin()) return;
        setFeedback('');
        try {
            const result = await accountingApi.syncOrder(input.data.orderId);
            // The adapter checks the original entity and mock receipt, including
            // alreadySynced. An old external log cannot confirm this simulation.
            const matches = result.log.provider === 'mock';
            if (!review.settle(!matches)) return;
            if (!matches) {
                setFeedback('回條與目前提供者不符，請查核原始紀錄。');
                return;
            }
            setOrderId('');
            setFeedback(result.alreadySynced ? '此訂單已有本機模擬紀錄，未重複建立。' : '已建立本機模擬紀錄，未送至外部。');
            void retryRead();
        } catch (err) {
            const unknown = unkeyedResultUnknown(err);
            if (!review.settle(unknown)) return;
            const status = (err as { response?: { status?: number } } | null)?.response?.status;
            if (isReportAccessDenied(err)) setWriteDenied(true);
            else if (status === 404 || status === 405) {
                // The source may be absent or an older server may have taken
                // the POST. Do not change paths, retry, or drop the order ID.
                setSimulationUnavailable(true);
                setFeedback('找不到本機模擬服務或原訂單。請先核對版本與訂單，再重新查詢。');
            } else setFeedback(unknown ? '未取得可確認的本機模擬回條。' : '模擬要求遭拒，請確認訂單與權限。');
        }
    }

    return (
        <div className="accounting-sync-page">
            <header className="page-header" style={{ marginBottom: '32px' }}>
                <h1 className="page-title">會計系統拋轉</h1>
                <p className="page-subtitle" style={{ color: 'var(--text-muted)' }}>
                    查閱歷史紀錄或在本機模擬訂單拋轉。本頁不會送往外部會計平台。
                </p>
            </header>

            {/* Provider info card */}
            <div className="card" style={{ marginBottom: '24px', padding: '20px' }}>
                <h2 style={{ marginBottom: '12px', fontSize: '16px', fontWeight: 700 }}>目前提供者</h2>
                {failed || providerRead.isError ? (
                    <div role="alert">
                        <p>{denied ? '拋轉存取被拒絕，請確認權限。' : statusRead.isError
                            ? '無法核對提供者和拋轉紀錄，暫停顯示先前資料。' : '無法確認提供者設定，僅可查閱歷史紀錄。'}</p>
                        <button className="btn btn-ghost" type="button" disabled={fetching} onClick={retryRead}>重新查詢提供者與紀錄</button>
                    </div>
                ) : !visible ? (
                    <p role="status">正在讀取提供者與紀錄…</p>
                ) : provider ? (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                        <div style={{ fontSize: '18px', fontWeight: 600, textTransform: 'capitalize' }}>
                            {provider.name}
                        </div>
                        <span className={`badge ${verified ? 'badge-info' : 'badge-warning'}`}>
                            {verified ? '僅限本機模擬' : '僅供查閱'}
                        </span>
                        {!verified && provider.name === 'mock' && provider.configured && <>
                            <p role="status">尚未確認服務支援本機模擬，目前只可查閱歷史紀錄。</p>
                            <button className="btn btn-ghost" type="button" disabled={fetching || review.notice.phase === 'sending'}
                                onClick={retryRead}>重新查詢提供者與紀錄</button>
                        </>}
                    </div>
                ) : (
                    <p style={{ color: 'var(--text-muted)' }}>無法取得提供者資訊</p>
                )}
            </div>

            {/* Manual sync */}
            <div className="card" style={{ marginBottom: '24px', padding: '20px' }}>
                <h2 style={{ marginBottom: '12px', fontSize: '16px', fontWeight: 700 }}>訂單拋轉模擬</h2>
                {!canManage && <p>目前只可查詢，沒有本機模擬權限。</p>}
                {canManage && !denied && <form onSubmit={handleSync} style={{ display: 'flex', gap: '12px', alignItems: 'flex-end', flexWrap: 'wrap' }}>
                    <div className="input-group" style={{ flex: 1, marginBottom: 0 }}>
                        <label className="input-label" htmlFor="sync-order-id">訂單 ID</label>
                        <input
                            id="sync-order-id"
                            disabled={blocked}
                            className="input-field"
                            type="text"
                            placeholder="輸入訂單 ID"
                            value={orderId}
                            onChange={(e) => setOrderId(e.target.value)}
                        />
                    </div>
                    <button
                        type="submit"
                        className="btn btn-primary"
                        disabled={blocked || !orderId.trim()}
                    >
                        {review.notice.phase === 'sending' ? '模擬中…' : '執行本機模擬'}
                    </button>
                </form>}
                {visible && feedback && <p role={review.uncertain ? 'alert' : 'status'}>{feedback}</p>}
                <UnkeyedReviewNotice {...review.notice} action="本機模擬" pendingLabel="正在建立本機模擬紀錄，請勿重複操作。"
                    key={JSON.stringify([denied, providerRead.data?.name, providerRead.data?.simulationVerified])}
                    hint="請核對原訂單與模擬紀錄，最近 50 筆可能不含原單。清單沒有紀錄不代表操作未執行。"
                    acknowledgement="已核對帳務，清除原單另選訂單" onAcknowledged={clearDraft}
                    canReview={canManage && !denied && !providerRead.isError
                        && providerRead.data?.name === 'mock' && providerRead.data.configured
                        && providerRead.data.simulationVerified === true && !simulationUnavailable}
                    fetching={fetching} reload={reload}
                    visibleAt={logs ? statusRead.dataUpdatedAt : undefined} />
            </div>

            {/* Recent sync logs */}
            <div className="card table-container">
                <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border-color)' }}>
                    <h2 style={{ fontSize: '16px', fontWeight: 700 }}>近期拋轉紀錄</h2>
                </div>
                {failed ? (
                    <p>目前無法確認拋轉紀錄，請重新查詢，勿重送。</p>
                ) : !logs ? (
                    <p role="status">正在讀取拋轉紀錄…</p>
                ) : (
                    <table className="table">
                        <thead>
                            <tr>
                                <th>類型</th>
                                <th>Entity ID</th>
                                <th>提供者</th>
                                <th>狀態</th>
                                <th>External ID</th>
                                <th>同步時間</th>
                                <th>錯誤訊息</th>
                            </tr>
                        </thead>
                        <tbody>
                            {logs.length === 0 ? (
                                <tr>
                                    <td colSpan={7} style={{ textAlign: 'center', padding: '40px', color: 'var(--text-muted)' }}>
                                        目前沒有拋轉紀錄。
                                    </td>
                                </tr>
                            ) : (
                                logs.map((log) => (
                                    <tr key={log.id}>
                                        <td>{log.entityType}</td>
                                        <td style={{ fontFamily: 'monospace', fontSize: '12px' }}>
                                            {log.entityId.slice(0, 12)}…
                                            {log.entityType === 'order' && log.entityId === orderId.trim() && <strong> 本次訂單</strong>}
                                        </td>
                                        <td style={{ textTransform: 'capitalize' }}>{log.provider}</td>
                                        <td>
                                            <span className={`badge ${
                                                log.status === 'synced' ? 'badge-info'
                                                    : log.status === 'failed' ? 'badge-danger'
                                                        : 'badge-warning'
                                            }`}>
                                                {log.status}
                                            </span>
                                            <p style={{ whiteSpace: 'normal' }}>{log.provider !== 'mock'
                                                ? '歷史紀錄，外部結果待核對。'
                                                : log.status === 'synced' && (!log.syncedAt || !log.externalId || !simulationId.test(log.externalId))
                                                    ? '僅本機模擬，舊回條待核對。' : '僅本機模擬，未送往外部。'}</p>
                                        </td>
                                        <td style={{ fontFamily: 'monospace', fontSize: '12px' }}>
                                            {log.externalId || '-'}
                                        </td>
                                        <td style={{ fontSize: '13px' }}>
                                            {log.syncedAt ? new Date(log.syncedAt).toLocaleString('zh-TW') : '-'}
                                        </td>
                                        <td style={{ fontSize: '12px', color: 'var(--text-muted)', maxWidth: '280px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={log.errorMessage || ''}>
                                            {log.errorMessage || '-'}
                                        </td>
                                    </tr>
                                ))
                            )}
                        </tbody>
                    </table>
                )}
            </div>
        </div>
    );
}

export default function AccountingSyncPage() {
    const { user, loading, scope } = useReaderSession();
    if (loading) return <p role="status">確認登入中…</p>;
    if (!user?.permissions.includes('read:accounting')) return <p role="alert">無法核對拋轉紀錄，請確認讀取權限。</p>;
    return (
        <PlanGate plan="pro">
            <AccountingSyncPageInner key={scope} scope={scope} canManage={user.permissions.includes('manage:accounting')} />
        </PlanGate>
    );
}
