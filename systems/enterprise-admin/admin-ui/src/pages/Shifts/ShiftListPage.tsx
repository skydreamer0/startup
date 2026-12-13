import StoreDayPanel from './StoreDayPanel';
import './ShiftListPage.css';
import { useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useReaderSession } from '../../hooks/useReaderSession';
import { useGuardedRead } from '../../hooks/useGuardedRead';
import { isReportAccessDenied } from '../../components/ReportReadNotice';
import { UnkeyedReviewNotice, unkeyedResultUnknown, useUnkeyedReview } from '../../hooks/useUnkeyedReview';
import { closeShiftBody, createSettlementBody, legacySettlementInstant, openShiftBody } from '../../../../packages/contracts/src/v1/register';
import { shiftsApi, Shift } from '../../api/shifts';
import { settlementsApi, DailySettlement } from '../../api/batches';

type ActiveTab = 'shifts' | 'settlements';

type ShiftForm = {
    staffId: string;
    openingCash: string;
    notes: string;
};

type CloseShiftForm = {
    closingCash: string;
    notes: string;
};

type SettlementForm = {
    shiftId: string;
    date: string;
    totalSales: string;
    totalOrders: string;
    cashAmount: string;
    cardAmount: string;
    linePayAmount: string;
    otherAmount: string;
    notes: string;
};

const emptyShiftForm: ShiftForm = {
    staffId: '',
    openingCash: '',
    notes: '',
};

const emptyCloseForm: CloseShiftForm = {
    closingCash: '',
    notes: '',
};

const emptySettlementForm: SettlementForm = {
    shiftId: '',
    date: '',
    totalSales: '',
    totalOrders: '',
    cashAmount: '',
    cardAmount: '',
    linePayAmount: '',
    otherAmount: '',
    notes: '',
};

const amount = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 4 });
// Legacy dates are recorded instants, not formal store-day labels. Keep the
// original device rendering, and make another calendar date explicit when it differs.
function LegacySettlementDate({ value }: { value: string }) {
    const stamp = new Date(value);
    const deviceDate = stamp.toLocaleDateString('zh-TW');
    const taipeiDate = stamp.toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' });
    return <>
        {deviceDate !== taipeiDate && <span>裝置日期 </span>}
        <time dateTime={value} title={value}>{deviceDate}</time>
        {deviceDate !== taipeiDate && <small style={{ display: 'block' }}>台北日期 {taipeiDate}</small>}
    </>;
}

export default function ShiftListPage() {
    const { user, loading, scope } = useReaderSession();
    if (loading) return <p role="status">確認登入中…</p>;
    if (!user?.permissions.includes('read:shifts')) return <p role="alert">無法核對班別與日結，請確認讀取權限。</p>;
    return <ShiftLists key={scope} scope={scope} canManage={user.permissions.includes('manage:shifts')} />;
}

function ShiftLists({ scope, canManage }: { scope: string; canManage: boolean }) {
    const [activeTab, setActiveTab] = useState<ActiveTab>('shifts');
    const [statusFilter, setStatusFilter] = useState('');
    const [showCreateShift, setShowCreateShift] = useState(false);
    const [showCloseShift, setShowCloseShift] = useState<Shift | null>(null);
    const [shiftForm, setShiftForm] = useState<ShiftForm>(emptyShiftForm);
    const [closeForm, setCloseForm] = useState<CloseShiftForm>(emptyCloseForm);
    const [saving, setSaving] = useState(false);
    const sending = useRef(false);
    const [writeMessage, setWriteMessage] = useState('');
    const [writeDenied, setWriteDenied] = useState(false);

    // Settlement state
    const [showCalculate, setShowCalculate] = useState(false);
    const [showCreateSettlement, setShowCreateSettlement] = useState(false);
    const [calculateShiftId, setCalculateShiftId] = useState('');
    const [calculateResult, setCalculateResult] = useState<Record<string, unknown> | null>(null);
    const [calculating, setCalculating] = useState(false);
    const [calculationError, setCalculationError] = useState('');
    const calculationId = useRef(0);
    const [settlementForm, setSettlementForm] = useState<SettlementForm>(emptySettlementForm);

    const queryClient = useQueryClient();

    const shiftRead = useGuardedRead({
        queryKey: ['shifts', scope, statusFilter], gcTime: 0,
        queryFn: ({ signal }) => shiftsApi.getAll({ status: statusFilter || undefined }, signal),
        retry: false,
    });
    const settlementRead = useGuardedRead({
        queryKey: ['settlements', scope], gcTime: 0,
        queryFn: ({ signal }) => settlementsApi.getAll({}, signal),
        enabled: activeTab === 'settlements',
        retry: false,
    });
    const denied = writeDenied || isReportAccessDenied(shiftRead.error)
        || (activeTab === 'settlements' && isReportAccessDenied(settlementRead.error));
    const shiftReady = !denied && shiftRead.isSuccess && !shiftRead.isError && !shiftRead.isFetching;
    const settlementReady = !denied && !shiftRead.isError && settlementRead.isSuccess && !settlementRead.isError && !settlementRead.isFetching;
    const shifts: Shift[] = shiftReady ? shiftRead.data?.data ?? [] : [];
    const settlements: DailySettlement[] = settlementReady ? settlementRead.data?.data ?? [] : [];
    const shiftReview = useUnkeyedReview('班別', scope, denied || shiftRead.isError);
    const settlementReview = useUnkeyedReview('舊日結', scope, denied || shiftRead.isError || settlementRead.isError);
    const canEditShift = canManage && shiftReady && !saving && !shiftReview.blocked;
    const canEditSettlement = canManage && settlementReady && !saving && !settlementReview.blocked;
    const editing = showCreateShift || !!showCloseShift || showCreateSettlement;
    const notice = writeMessage && <p role="alert">{writeMessage}</p>;

    function clearEditor() {
        setShowCreateShift(false);
        setShiftForm(emptyShiftForm);
        setShowCloseShift(null);
        setCloseForm(emptyCloseForm);
        setShowCreateSettlement(false);
        setSettlementForm(emptySettlementForm);
        setWriteMessage('');
    }
    function cancelEditor() {
        if (!sending.current) clearEditor();
    }
    function closeCalculation() {
        calculationId.current++;
        setShowCalculate(false);
        setCalculating(false);
        setCalculateShiftId('');
        setCalculateResult(null);
        setCalculationError('');
    }
    useLayoutEffect(() => {
        if (denied || shiftRead.isError || (activeTab === 'settlements' && settlementRead.isError)) {
            clearEditor();
            closeCalculation();
        }
    }, [denied, shiftRead.isError, settlementRead.isError, activeTab]);
    useLayoutEffect(() => {
        // A recalculated snapshot never inherits totals from an older list.
        calculationId.current++;
        setCalculating(false);
        setCalculateResult(null);
        setCalculationError('');
    }, [shiftRead.dataUpdatedAt, settlementRead.dataUpdatedAt]);

    async function retryLists() {
        const shift = await shiftRead.refetch();
        if (!shiftReview.active.current || !shift.isSuccess) return;
        if (activeTab === 'settlements') {
            const settlement = await settlementRead.refetch();
            if (!settlement.isSuccess || !settlementReview.active.current) return;
        }
        setWriteDenied(false);
    }

    async function submit(kind: ActiveTab, send: () => Promise<unknown>) {
        const gate = kind === 'shifts' ? shiftReview : settlementReview;
        if (activeTab !== kind || sending.current || !(kind === 'shifts' ? canEditShift : canEditSettlement)
            || !gate.begin()) return;
        sending.current = true;
        setSaving(true);
        setWriteMessage('');
        try {
            await send();
            if (!gate.settle(false)) return;
            clearEditor();
            void queryClient.invalidateQueries({ queryKey: [kind, scope] });
        } catch (err) {
            const unknown = unkeyedResultUnknown(err);
            if (!gate.settle(unknown)) return;
            if (isReportAccessDenied(err)) setWriteDenied(true);
            else if (!unknown) setWriteMessage('要求遭拒，請核對輸入與原紀錄。');
            else if (editing) setWriteMessage('結果尚未確認，請勿重送。請先記下核對資訊並取消表單，回清單查回原紀錄。');
        } finally {
            sending.current = false;
            if (gate.active.current) setSaving(false);
        }
    }

    function openCreateShift() {
        if (!canEditShift || sending.current || editing) return;
        clearEditor();
        setShowCreateShift(true);
    }

    function handleCreateShift(e: React.FormEvent) {
        e.preventDefault();
        if (!showCreateShift || !canEditShift) return;
        const body = openShiftBody.safeParse({
            staffId: shiftForm.staffId,
            openingCash: shiftForm.openingCash ? Number(shiftForm.openingCash) : undefined,
            notes: shiftForm.notes || undefined,
        });
        if (!body.success) return setWriteMessage('請確認員工 ID 與開班金額。');
        void submit('shifts', () => shiftsApi.create(body.data));
    }

    function openCloseShift(shift: Shift) {
        if (!canEditShift || sending.current || editing || shift.status !== 'OPEN') return;
        clearEditor();
        setShowCloseShift(shift);
    }

    function handleCloseShift(e: React.FormEvent) {
        e.preventDefault();
        if (!showCloseShift || !canEditShift) return;
        if (!shifts.some(row => row.id === showCloseShift.id && row.status === 'OPEN')) {
            return setWriteMessage('原班別已異動，請回清單重新確認。');
        }
        const body = closeShiftBody.safeParse({ closingCash: Number(closeForm.closingCash), notes: closeForm.notes || undefined });
        if (!body.success) return setWriteMessage('請確認收班金額。');
        void submit('shifts', () => shiftsApi.close(showCloseShift.id, body.data));
    }

    // --- Settlement actions ---

    function openCreateSettlement() {
        // The date input is a calendar label; opening again reads today's Taipei date.
        const date = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
        clearEditor();
        setSettlementForm({ ...emptySettlementForm, date });
        setShowCreateSettlement(true);
    }


    async function handleCalculate() {
        if (!showCalculate || !canManage || !shiftReady || !settlementReady || calculating
            || !shifts.some(row => row.id === calculateShiftId)) return;
        const request = ++calculationId.current;
        setCalculateResult(null);
        setCalculationError('');
        setCalculating(true);
        try {
            const result = await settlementsApi.calculate(calculateShiftId);
            if (request !== calculationId.current || !settlementReview.active.current) return;
            if (result.data.shiftId !== calculateShiftId) throw new Error('班別不符');
            setCalculateResult(result.data);
        } catch (err) {
            if (request !== calculationId.current || !settlementReview.active.current) return;
            if (isReportAccessDenied(err)) setWriteDenied(true);
            else setCalculationError('此班別的日結金額尚未取得，請重新試算。');
        } finally {
            if (request === calculationId.current && settlementReview.active.current) setCalculating(false);
        }
    }

    function handleCreateSettlement(e: React.FormEvent) {
        e.preventDefault();
        if (!showCreateSettlement || !canEditSettlement || !shiftReady) return;
        if (!shifts.some(row => row.id === settlementForm.shiftId)) return setWriteMessage('請重新確認班別。');
        try {
            const body = createSettlementBody.parse({
                shiftId: settlementForm.shiftId,
                date: legacySettlementInstant(settlementForm.date),
                totalSales: Number(settlementForm.totalSales),
                totalOrders: Number(settlementForm.totalOrders),
                cashAmount: Number(settlementForm.cashAmount),
                cardAmount: Number(settlementForm.cardAmount),
                linePayAmount: Number(settlementForm.linePayAmount),
                otherAmount: Number(settlementForm.otherAmount),
                notes: settlementForm.notes || undefined,
            });
            void submit('settlements', () => settlementsApi.create(body));
        } catch {
            setWriteMessage('請確認班別、日期與日結金額。');
        }
    }

    function handleConfirmSettlement(id: string) {
        if (!canEditSettlement || sending.current || editing || showCalculate || !settlements.some(row => row.id === id && !row.confirmedAt)) return;
        if (!confirm('確定要確認此日結記錄嗎？')) return;
        void submit('settlements', () => settlementsApi.confirm(id));
    }

    return (
        <div className="shift-list-page">
            <header className="page-header" style={{ marginBottom: '32px' }}>
                <h1 className="page-title">班別管理與日結</h1>
                <p className="page-subtitle" style={{ color: 'var(--text-muted)' }}>管理班別開收班與日結報表</p>
            </header>

            {/* Tab Navigation */}
            <div className="flex gap-8" style={{ marginBottom: '24px', borderBottom: '1px solid var(--border-color)' }}>
                <button
                    className={`btn ${activeTab === 'shifts' ? 'btn-primary' : 'btn-ghost'}`}
                    style={{ borderRadius: '6px 6px 0 0' }}
                    disabled={saving || editing || showCalculate}
                    onClick={() => { setWriteMessage(''); setActiveTab('shifts'); }}
                >
                    班別管理
                </button>
                <button
                    className={`btn ${activeTab === 'settlements' ? 'btn-primary' : 'btn-ghost'}`}
                    style={{ borderRadius: '6px 6px 0 0' }}
                    disabled={saving || editing || showCalculate}
                    onClick={() => { setWriteMessage(''); setActiveTab('settlements'); }}
                >
                    日結報表
                </button>
            </div>

            {!canManage && <p>目前僅可查詢班別與日結。</p>}
            {!editing && notice}
            {/* Shifts Tab */}
            {activeTab === 'shifts' && (
                <>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                        <div className="flex gap-8">
                            <select
                                className="input-control"
                                style={{ width: '160px' }}
                                value={statusFilter}
                                disabled={saving || editing}
                                onChange={(e) => setStatusFilter(e.target.value)}
                            >
                                <option value="">全部</option>
                                <option value="OPEN">進行中</option>
                                <option value="CLOSED">已結班</option>
                            </select>
                        </div>
                        <button className="btn btn-primary" disabled={!canEditShift || editing} onClick={openCreateShift}>+ 開班</button>
                    </div>
                    {!editing && <UnkeyedReviewNotice {...shiftReview.notice} key={statusFilter} action="開班或交班"
                        hint="請切換至全部，以員工、班別時間與金額核對原操作。" acknowledgement="已核對班別，解除操作限制"
                        canReview={canManage && !denied && !statusFilter} fetching={shiftRead.isFetching}
                        reload={shiftRead.refetch} visibleAt={shiftReady ? shiftRead.dataUpdatedAt : undefined} />}

                    <div className="card table-container shift-table-scroll" role="region" aria-label="班別清單，可水平捲動" tabIndex={0}>
                        {denied || shiftRead.isError ? <div role="alert">
                            無法核對班別清單。<button type="button" disabled={shiftRead.isFetching} onClick={retryLists}>重新查詢班別</button>
                        </div> : !shiftReady ? (
                            <div className="card"><p role="status">正在讀取班別…</p></div>
                        ) : (
                            <table className="table">
                                <thead>
                                    <tr>
                                        <th>值班人員</th>
                                        <th>狀態</th>
                                        <th>開班時間</th>
                                        <th>收班時間</th>
                                        <th>開班金額</th>
                                        <th>收班金額</th>
                                        <th>訂單數</th>
                                        <th style={{ textAlign: 'right' }}>操作</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {shifts.length === 0 ? (
                                        <tr>
                                            <td colSpan={8} style={{ textAlign: 'center', padding: '40px', color: 'var(--text-muted)' }}>
                                                目前沒有班別資料。
                                            </td>
                                        </tr>
                                    ) : (
                                        shifts.map((shift) => (
                                            <tr key={shift.id}>
                                                <td>
                                                    <div style={{ fontWeight: 600 }}>{shift.staff?.fullName || shift.staffId}</div>
                                                </td>
                                                <td>
                                                    <span className={`badge ${shift.status === 'OPEN' ? 'badge-success' : 'badge-warning'}`}>
                                                        {shift.status === 'OPEN' ? '進行中' : '已結班'}
                                                    </span>
                                                </td>
                                                <td style={{ fontSize: '13px' }}>
                                                    {new Date(shift.openedAt).toLocaleString('zh-TW')}
                                                </td>
                                                <td style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
                                                    {shift.closedAt ? new Date(shift.closedAt).toLocaleString('zh-TW') : '-'}
                                                </td>
                                                <td>${amount.format(Number(shift.openingCash ?? 0))}</td>
                                                <td>{shift.closingCash != null ? `$${amount.format(Number(shift.closingCash))}` : '-'}</td>
                                                <td>{shift._count?.orders ?? '-'}</td>
                                                <td style={{ textAlign: 'right' }}>
                                                    {shift.status === 'OPEN' && (
                                                        <button
                                                            className="btn btn-ghost btn-sm"
                                                            onClick={() => openCloseShift(shift)}
                                                            disabled={!canEditShift || editing}
                                                        >
                                                            交班
                                                        </button>
                                                    )}
                                                </td>
                                            </tr>
                                        ))
                                    )}
                                </tbody>
                            </table>
                        )}
                    </div>
                </>
            )}

            {/* Settlements Tab */}
            {activeTab === 'settlements' && (
                <>
                    <StoreDayPanel />
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '12px', marginBottom: '16px' }}>
                        <button className="btn btn-ghost" disabled={!canManage || !shiftReady || !settlementReady || saving || editing || showCalculate}
                            onClick={() => { closeCalculation(); setShowCalculate(true); }}>
                            試算日結
                        </button>
                        <button className="btn btn-primary" disabled={!canEditSettlement || !shiftReady || editing || showCalculate}
                            onClick={openCreateSettlement}>
                            + 建立日結
                        </button>
                    </div>

                    {!editing && !showCalculate && <UnkeyedReviewNotice {...settlementReview.notice} action="舊日結登錄或確認"
                        hint="請核對原班別、日期、金額和確認狀態。" acknowledgement="已核對舊日結，解除操作限制"
                        canReview={canManage && !denied && !shiftRead.isError} fetching={settlementRead.isFetching}
                        reload={settlementRead.refetch} visibleAt={settlementReady ? settlementRead.dataUpdatedAt : undefined} />}
                    <div className="card table-container shift-table-scroll" role="region" aria-label="日結紀錄，可水平捲動" tabIndex={0}>
                        {denied || settlementRead.isError || shiftRead.isError ? <div role="alert">
                            無法核對舊日結紀錄。<button type="button" disabled={settlementRead.isFetching || shiftRead.isFetching} onClick={retryLists}>重新查詢舊日結</button>
                        </div> : !settlementReady ? (
                            <div className="card"><p role="status">正在讀取舊日結…</p></div>
                        ) : (
                            <table className="table">
                                <thead>
                                    <tr>
                                        <th>日期（UTC）</th>
                                        <th>班別</th>
                                        <th>總銷售</th>
                                        <th>訂單數</th>
                                        <th>現金</th>
                                        <th>刷卡</th>
                                        <th>LINE Pay</th>
                                        <th>確認狀態</th>
                                        <th style={{ textAlign: 'right' }}>操作</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {settlements.length === 0 ? (
                                        <tr>
                                            <td colSpan={9} style={{ textAlign: 'center', padding: '40px', color: 'var(--text-muted)' }}>
                                                目前沒有日結記錄。
                                            </td>
                                        </tr>
                                    ) : (
                                        settlements.map((s) => (
                                            <tr key={s.id}>
                                                <td style={{ fontWeight: 600 }}>
                                                    <LegacySettlementDate value={s.date} />
                                                </td>
                                                <td style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                                                    {s.shift?.staff?.fullName || s.shiftId.slice(0, 8)}
                                                </td>
                                                <td style={{ fontWeight: 700 }}>${amount.format(Number(s.totalSales))}</td>
                                                <td>{s.totalOrders}</td>
                                                <td>${amount.format(Number(s.cashAmount))}</td>
                                                <td>${amount.format(Number(s.cardAmount))}</td>
                                                <td>${amount.format(Number(s.linePayAmount))}</td>
                                                <td>
                                                    <span className={`badge ${s.confirmedAt ? 'badge-success' : 'badge-warning'}`}>
                                                        {s.confirmedAt ? '已確認' : '待確認'}
                                                    </span>
                                                </td>
                                                <td style={{ textAlign: 'right' }}>
                                                    {!s.confirmedAt && (
                                                        <button
                                                            className="btn btn-ghost btn-sm"
                                                            onClick={() => handleConfirmSettlement(s.id)}
                                                            disabled={!canEditSettlement || editing || showCalculate}
                                                        >
                                                            確認
                                                        </button>
                                                    )}
                                                </td>
                                            </tr>
                                        ))
                                    )}
                                </tbody>
                            </table>
                        )}
                    </div>
                </>
            )}

            {/* Create Shift Modal */}
            {!denied && showCreateShift && (
                <div className="modal-overlay" onClick={cancelEditor}>
                    <div className="modal-content card" onClick={(e) => e.stopPropagation()}>
                        <h2 className="modal-title">開班</h2>
                        <form onSubmit={handleCreateShift}>
                            {notice}
                            <fieldset className="login-form" disabled={!(canEditShift)}
                                style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="opening-staff">員工 ID</label>
                                    <input
                                        id="opening-staff"
                                        className="input-field"
                                        type="text"
                                        required
                                        placeholder="輸入員工 ID"
                                        value={shiftForm.staffId}
                                        onChange={(e) => setShiftForm({ ...shiftForm, staffId: e.target.value })}
                                    />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">開班金額</label>
                                    <input
                                        className="input-field"
                                        type="number"
                                        min="0"
                                        step="1"
                                        placeholder="0"
                                        value={shiftForm.openingCash}
                                        onChange={(e) => setShiftForm({ ...shiftForm, openingCash: e.target.value })}
                                    />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">備註</label>
                                    <input
                                        className="input-field"
                                        type="text"
                                        value={shiftForm.notes}
                                        onChange={(e) => setShiftForm({ ...shiftForm, notes: e.target.value })}
                                    />
                                </div>
                            </fieldset>
                            <div className="modal-actions">
                                <button type="button" className="btn btn-ghost" disabled={saving} onClick={cancelEditor}>取消</button>
                                <button type="submit" className="btn btn-primary" disabled={!(canEditShift)}>
                                    {saving ? '開班中...' : '確認開班'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* Close Shift Modal */}
            {!denied && showCloseShift && (
                <div className="modal-overlay" onClick={cancelEditor}>
                    <div className="modal-content card" onClick={(e) => e.stopPropagation()}>
                        <h2 className="modal-title">交班 — {showCloseShift.staff?.fullName || showCloseShift.staffId}</h2>
                        <form onSubmit={handleCloseShift}>
                            {notice}
                            <fieldset className="login-form" disabled={!(canEditShift)}
                                style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="shift-closing-cash">收班金額</label>
                                    <input
                                        className="input-field"
                                        id="shift-closing-cash"
                                        type="number"
                                        min="0"
                                        step="0.0001"
                                        required
                                        placeholder="0"
                                        value={closeForm.closingCash}
                                        onChange={(e) => setCloseForm({ ...closeForm, closingCash: e.target.value })}
                                    />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">備註</label>
                                    <input
                                        className="input-field"
                                        type="text"
                                        value={closeForm.notes}
                                        onChange={(e) => setCloseForm({ ...closeForm, notes: e.target.value })}
                                    />
                                </div>
                            </fieldset>
                            <div className="modal-actions">
                                <button type="button" className="btn btn-ghost" disabled={saving} onClick={cancelEditor}>取消</button>
                                <button type="submit" className="btn btn-primary" disabled={!(canEditShift)}>
                                    {saving ? '處理中...' : '確認交班'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* Calculate Settlement Modal */}
            {!denied && showCalculate && (
                <div className="modal-overlay" onClick={closeCalculation}>
                    <div className="modal-content card" onClick={(e) => e.stopPropagation()}>
                        <h2 className="modal-title">試算日結</h2>
                        <div className="login-form">
                            <div className="input-group">
                                <label className="input-label" htmlFor="calculate-shift">選擇班別 ID</label>
                                <select
                                    id="calculate-shift"
                                    className="input-field"
                                    value={calculateShiftId}
                                    disabled={calculating || !shiftReady || !settlementReady}
                                    onChange={(e) => { setCalculateResult(null); setCalculationError(''); setCalculateShiftId(e.target.value); }}
                                >
                                    <option value="">選擇班別</option>
                                    {shifts.map((s) => (
                                        <option key={s.id} value={s.id}>
                                            {s.staff?.fullName || s.staffId} — {new Date(s.openedAt).toLocaleString('zh-TW')}
                                        </option>
                                    ))}
                                </select>
                            </div>
                            <button
                                className="btn btn-primary"
                                style={{ width: '100%' }}
                                onClick={handleCalculate}
                                disabled={!shiftReady || !settlementReady || calculating || !calculateShiftId}
                            >
                                {calculating ? '計算中...' : '試算'}
                            </button>
                            {calculationError && <p role="alert">{calculationError}</p>}
                            {!calculating && shiftReady && settlementReady && calculateResult && calculateResult.shiftId === calculateShiftId && (
                                <div className="card" style={{ marginTop: '16px', background: 'var(--bg-secondary)', padding: '16px' }}>
                                    <h3 style={{ marginBottom: '12px', fontWeight: 700 }}>試算結果</h3>
                                    <pre style={{ fontSize: '13px', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                                        {JSON.stringify(calculateResult, null, 2)}
                                    </pre>
                                </div>
                            )}
                        </div>
                        <div className="modal-actions">
                            <button className="btn btn-ghost" onClick={closeCalculation}>關閉</button>
                        </div>
                    </div>
                </div>
            )}

            {/* Create Settlement Modal */}
            {!denied && showCreateSettlement && (
                <div className="modal-overlay" onClick={cancelEditor}>
                    <div className="modal-content card" onClick={(e) => e.stopPropagation()}>
                        <h2 className="modal-title">建立日結</h2>
                        <form onSubmit={handleCreateSettlement}>
                            {notice}
                            <fieldset className="login-form" disabled={!(canEditSettlement && shiftReady)}
                                style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="settlement-shift">班別</label>
                                    <select
                                        id="settlement-shift"
                                        className="input-field"
                                        required
                                        value={settlementForm.shiftId}
                                        onChange={(e) => setSettlementForm({ ...settlementForm, shiftId: e.target.value })}
                                    >
                                        <option value="">選擇班別</option>
                                        {shifts.map((s) => (
                                            <option key={s.id} value={s.id}>
                                                {s.staff?.fullName || s.staffId} — {new Date(s.openedAt).toLocaleString('zh-TW')}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                                <div className="input-group">
                                    <label className="input-label">舊日結日期（UTC 零時）</label>
                                    <input
                                        className="input-field"
                                        type="date"
                                        required
                                        value={settlementForm.date}
                                        onChange={(e) => setSettlementForm({ ...settlementForm, date: e.target.value })}
                                    />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">總銷售金額</label>
                                    <input
                                        className="input-field"
                                        type="number"
                                        min="0"
                                        step="0.01"
                                        required
                                        value={settlementForm.totalSales}
                                        onChange={(e) => setSettlementForm({ ...settlementForm, totalSales: e.target.value })}
                                    />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">訂單數</label>
                                    <input
                                        className="input-field"
                                        type="number"
                                        min="0"
                                        step="1"
                                        required
                                        value={settlementForm.totalOrders}
                                        onChange={(e) => setSettlementForm({ ...settlementForm, totalOrders: e.target.value })}
                                    />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">現金金額</label>
                                    <input
                                        className="input-field"
                                        type="number"
                                        min="0"
                                        step="0.01"
                                        required
                                        value={settlementForm.cashAmount}
                                        onChange={(e) => setSettlementForm({ ...settlementForm, cashAmount: e.target.value })}
                                    />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">刷卡金額</label>
                                    <input
                                        className="input-field"
                                        type="number"
                                        min="0"
                                        step="0.01"
                                        required
                                        value={settlementForm.cardAmount}
                                        onChange={(e) => setSettlementForm({ ...settlementForm, cardAmount: e.target.value })}
                                    />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">LINE Pay 金額</label>
                                    <input
                                        className="input-field"
                                        type="number"
                                        min="0"
                                        step="0.01"
                                        required
                                        value={settlementForm.linePayAmount}
                                        onChange={(e) => setSettlementForm({ ...settlementForm, linePayAmount: e.target.value })}
                                    />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">其他金額</label>
                                    <input
                                        className="input-field"
                                        type="number"
                                        min="0"
                                        step="0.01"
                                        required
                                        value={settlementForm.otherAmount}
                                        onChange={(e) => setSettlementForm({ ...settlementForm, otherAmount: e.target.value })}
                                    />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">備註</label>
                                    <input
                                        className="input-field"
                                        type="text"
                                        value={settlementForm.notes}
                                        onChange={(e) => setSettlementForm({ ...settlementForm, notes: e.target.value })}
                                    />
                                </div>
                            </fieldset>
                            <div className="modal-actions">
                                <button type="button" className="btn btn-ghost" disabled={saving} onClick={cancelEditor}>取消</button>
                                <button type="submit" className="btn btn-primary" disabled={!(canEditSettlement && shiftReady)}>
                                    {saving ? '建立中...' : '建立日結'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}
