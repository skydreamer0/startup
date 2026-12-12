import { useLayoutEffect, useRef, useState } from 'react';
import { useReaderSession } from '../../hooks/useReaderSession';
import { useGuardedRead } from '../../hooks/useGuardedRead';
import { currentAuthGeneration } from '../../api/authSession';
import { useParams, Link } from 'react-router-dom';
import { crmApi, Customer } from '../../api/crm';

export default function CustomerDetailPage() {
    const { id } = useParams<{ id: string }>();
    const { user, loading, scope } = useReaderSession();
    if (loading) return <p role="status">確認登入中…</p>;
    if (!user?.permissions.includes('read:crm')) return <p role="alert">無法讀取顧客資料，請確認權限。</p>;
    if (!id) return <p role="alert">缺少顧客編號。</p>;
    return <Profile key={JSON.stringify([id, scope])} scope={scope} id={id} editable={user.permissions.includes('manage:crm')} />;
}

function Profile({ scope, id, editable }: { scope: string; id: string; editable: boolean }) {
    const [newInteraction, setNewInteraction] = useState({ type: 'STORE_VISIT', content: '' });
    const [phase, setPhase] = useState<'idle' | 'saving' | 'unknown' | 'review'>('idle');
    const tenant = useRef<string | null>(null);
    const pending = useRef(false);
    const active = useRef(false);
    const generation = currentAuthGeneration();
    useLayoutEffect(() => {
        active.current = true;
        return () => { active.current = false; };
    }, []);
    const current = () => active.current && currentAuthGeneration() === generation;

    const { data: customer, isPending: loading, isFetching, isError, refetch } = useGuardedRead<Customer>({
        queryKey: ['crm', 'customer', id, scope],
        queryFn: async ({ signal }) => {
            const detail = await crmApi.getCustomerById(id, signal);
            // The editor is keyed by customer, user, session and grants. Even a
            // refresh after a valid receipt must keep the same customer scope.
            if (tenant.current !== null && tenant.current !== detail.tenantId) {
                throw new Error('顧客資料所屬範圍不符');
            }
            if (!signal.aborted) tenant.current = detail.tenantId;
            return detail;
        },
        gcTime: 0,
        retry: false,
    });

    // The v1 endpoint has no command ID. Even identical content in a fresh
    // history may refer to a different visit. Only the operator can reconcile it.
    async function readHistory() {
        if (!current() || isFetching || phase === 'saving') return;
        const fresh = await refetch({ throwOnError: true }).catch(() => null);
        if (!current() || !pending.current) return;
        setPhase(fresh?.isSuccess && !fresh.isFetching && fresh.data?.id === id
            && fresh.data.tenantId === tenant.current ? 'review' : 'unknown');
    }

    function reconcile(clear: boolean) {
        if (!current() || phase !== 'review' || isError || isFetching) return;
        if (clear) setNewInteraction(previous => ({ ...previous, content: '' }));
        pending.current = false;
        setPhase('idle');
    }

    async function handleAddInteraction(e: React.FormEvent) {
        e.preventDefault();
        if (!current() || !editable || isError || isFetching || !customer || pending.current
            || !newInteraction.content.trim()) return;
        tenant.current = customer.tenantId;
        pending.current = true;
        setPhase('saving');
        try {
            const row = await crmApi.addInteraction(id, newInteraction);
            if (!current()) return;
            if (row.tenantId !== customer.tenantId) throw new Error('互動紀錄所屬範圍不符');
        } catch {
            if (current()) setPhase('unknown');
            return;
        }
        pending.current = false;
        setPhase('idle');
        setNewInteraction(previous => ({ ...previous, content: '' }));
        void refetch();
    }

    if (isError) return <div role="alert">無法確認顧客明細，請核對權限或連線。
        <button type="button" className="btn btn-ghost" disabled={isFetching || phase === 'saving'}
            onClick={() => void readHistory()}>重新查詢</button>
    </div>;
    if (loading) return (
        <div className="p-20 flex justify-center">
            <div className="shimmer card" style={{ width: '100%', height: '400px' }}></div>
        </div>
    );

    if (!customer) return (
        <div className="p-20 text-center">
            <h2 style={{ color: '#ef4444' }}>Profile not found</h2>
            <Link to="/crm" className="btn btn-ghost mt-12">Return to Directory</Link>
        </div>
    );

    return (
        <div className="customer-detail-page">
            <header className="page-header" style={{ marginBottom: '32px' }}>
                <Link to="/crm" style={{ color: 'var(--text-muted)', fontSize: '14px', textDecoration: 'none', display: 'block', marginBottom: '8px' }}>
                    ← Back to Directory
                </Link>
                <h1 className="page-title">{customer.name || 'Anonymous Customer'}</h1>
                <p className="page-subtitle" style={{ color: 'var(--text-muted)' }}>Comprehensive customer profile and engagement timeline</p>
            </header>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '32px', overflowWrap: 'anywhere' }}>
                {/* Left: Stats Card */}
                <aside className="space-y-24" style={{ flex: '1 1 16rem', minWidth: 0 }}>
                    <section className="card" style={{ padding: '24px' }}>
                        <h3 style={{ fontSize: '16px', marginBottom: '20px', color: 'var(--text-primary)' }}>Contact Details</h3>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                            <div>
                                <label className="stat-label">Phone Number</label>
                                <div style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{customer.phone || 'N/A'}</div>
                            </div>
                            <div>
                                <label className="stat-label">LINE Connectivity</label>
                                <div>
                                    {customer.lineUid ? (
                                        <span className="badge badge-success">Connected</span>
                                    ) : (
                                        <span style={{ color: 'var(--text-muted)', fontSize: '13px' }}>Not Linked</span>
                                    )}
                                </div>
                            </div>
                        </div>
                    </section>

                    <section className="card" style={{ padding: '24px' }}>
                        <h3 style={{ fontSize: '16px', marginBottom: '20px', color: 'var(--text-primary)' }}>Commerce Summary</h3>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                            <div className="flex justify-between">
                                <span className="stat-label">Lifetime Value</span>
                                <span style={{ fontWeight: 800, color: '#818cf8' }}>${customer.totalSpent.toLocaleString()}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="stat-label">Total Orders</span>
                                <span style={{ fontWeight: 600 }}>{customer.purchaseCount}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="stat-label">Last Purchase</span>
                                <span style={{ fontSize: '13px' }}>
                                    {customer.lastPurchaseDate ? new Date(customer.lastPurchaseDate).toLocaleDateString() : 'Never'}
                                </span>
                            </div>
                        </div>
                    </section>
                </aside>

                {/* Right: Timeline & Activities */}
                <main className="space-y-24" style={{ flex: '2 1 32rem', minWidth: 0 }}>
                    {editable && <section className="card" style={{ padding: '28px' }}>
                        <h3 style={{ fontSize: '18px', marginBottom: '20px' }}>Log New Interaction</h3>
                        <form onSubmit={handleAddInteraction} aria-busy={phase === 'saving'}
                            style={{ display: 'flex', flexWrap: 'wrap', gap: '12px' }}>
                            <select
                                className="input-control"
                                aria-label="互動類型"
                                disabled={phase !== 'idle'}
                                style={{ width: '150px', maxWidth: '100%' }}
                                value={newInteraction.type}
                                onChange={e => setNewInteraction({ ...newInteraction, type: e.target.value })}
                            >
                                <option value="STORE_VISIT">🏪 Store Visit</option>
                                <option value="PHONE_CALL">📞 Phone Call</option>
                                <option value="LINE_MESSAGE">💬 LINE Msg</option>
                            </select>
                            <input
                                type="text"
                                className="input-control"
                                style={{ flex: '1 1 14rem', minWidth: 0 }}
                                aria-label="互動內容"
                                disabled={phase !== 'idle'}
                                placeholder="Note down key takeaways from this interaction..."
                                value={newInteraction.content}
                                onChange={e => setNewInteraction({ ...newInteraction, content: e.target.value })}
                                required
                            />
                            <button
                                type="submit"
                                disabled={phase !== 'idle' || isFetching || !newInteraction.content.trim()}
                                className="btn btn-primary"
                                style={{ padding: '0 24px' }}
                            >
                                {phase === 'saving' ? 'Saving...' : 'Log Note'}
                            </button>
                        </form>
                        {phase === 'unknown' && <p role="alert">無法確認寫入結果，請先查回互動紀錄，避免重複登記。
                            <button type="button" className="btn btn-ghost" disabled={isFetching}
                                onClick={() => void readHistory()}>重新查詢</button>
                        </p>}
                        {phase === 'review' && <div role="status">
                            <p>已查回互動紀錄。請核對下方紀錄的時間、類型與內容，再決定如何處理原稿。</p>
                            <button type="button" className="btn btn-ghost" disabled={isFetching}
                                onClick={() => reconcile(true)}>已核對，清除本次草稿</button>
                            <button type="button" className="btn btn-ghost" disabled={isFetching}
                                onClick={() => reconcile(false)}>已確認未登記，返回編輯</button>
                        </div>}
                    </section>}

                    <section className="card" style={{ padding: '28px' }}>
                        <h3 style={{ fontSize: '18px', marginBottom: '24px' }}>Engagement History</h3>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', position: 'relative' }}>
                            {customer.interactions?.length === 0 ? (
                                <div style={{ textAlign: 'center', padding: '40px', color: 'var(--text-muted)' }}>
                                    No records found in historical timeline.
                                </div>
                            ) : (
                                [...(customer.interactions ?? [])].reverse().map((int) => (
                                    <div key={int.id} style={{
                                        padding: '16px',
                                        background: 'rgba(255,255,255,0.02)',
                                        borderRadius: '12px',
                                        border: '1px solid var(--border)',
                                        display: 'flex',
                                        gap: '16px'
                                    }}>
                                        <div style={{
                                            width: '40px',
                                            height: '40px',
                                            background: 'var(--bg-hover)',
                                            borderRadius: '10px',
                                            display: 'flex',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            fontSize: '18px'
                                        }}>
                                            {int.type === 'STORE_VISIT' ? '🏪' : int.type === 'LINE_MESSAGE' ? '💬' : '📞'}
                                        </div>
                                        <div style={{ flex: 1 }}>
                                            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', marginBottom: '4px' }}>
                                                <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                                                    {int.type.replace('_', ' ')}
                                                </span>
                                                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                                                    {new Date(int.interactedAt).toLocaleString()}
                                                </span>
                                            </div>
                                            <p style={{ margin: 0, fontSize: '14px', lineHeight: '1.6' }}>{int.content}</p>
                                        </div>
                                    </div>
                                ))
                            )}
                        </div>
                    </section>
                </main>
            </div>
        </div>
    );
}
