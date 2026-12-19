import { useReaderSession } from '../../hooks/useReaderSession';
import BatchAuditPanel from './BatchAuditPanel';
import BatchTraceDialog from './BatchTraceDialog';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useGuardedRead } from '../../hooks/useGuardedRead';
import { batchesApi, ProductBatch } from '../../api/batches';
import { loadReceiptProductChoices } from '../../api/receiptProducts';
import { useAuth } from '../../hooks/authContext';
import { createProductBatchSchema } from '../../../../packages/contracts/src/v1/catalog';
import { isReportAccessDenied } from '../../components/ReportReadNotice';
import { CatalogCreationReview, createResultUnknown, UnconfirmedCreation, useCatalogCreationReview } from './useCatalogCreationReview';
import './BatchListPage.css';

type ApiError = {
    response?: {
        status?: number;
        data?: {
            error?: {
                message?: string;
            };
        };
    };
};

type BatchForm = {
    productId: string;
    batchNumber: string;
    expiryDate: string;
    quantity: string;
    costPrice: string;
    status: ProductBatch['status'];
    reason: string;
};

const emptyBatchForm: BatchForm = {
    productId: '',
    batchNumber: '',
    expiryDate: '',
    quantity: '',
    costPrice: '',
    status: 'QUARANTINE',
    reason: '',
};

function getExpiryStatus(expiryDate: string): { label: string; badgeClass: string } {
    const calendar = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' });
    const today = new Date(`${calendar.format(new Date())}T00:00:00Z`);
    const expiry = new Date(`${calendar.format(new Date(expiryDate))}T00:00:00Z`);

    if (expiry <= today) {
        return { label: '到期不可出庫', badgeClass: 'badge-danger' };
    }

    const diffMs = expiry.getTime() - today.getTime();
    const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

    if (diffDays <= 30) {
        return { label: '即將到期', badgeClass: 'badge-warning' };
    }

    return { label: '效期有效', badgeClass: 'badge-success' };
}

export default function BatchListPage() {
    const { user, loading, scope } = useReaderSession();
    if (loading) return <p role="status">確認登入中…</p>;
    if (!user) return <p role="alert">請先登入以查詢批次。</p>;
    return <BatchCatalogue key={scope} scope={scope} permissions={user.permissions} />;
}

function BatchCatalogue({ scope, permissions }: { scope: string; permissions: readonly string[] }) {
    const { user, loading: authLoading, hasPermission } = useAuth();
    const canTrace = !authLoading && !!user && hasPermission('read:products');
    const canReceive = !authLoading && hasPermission('create:products');
    const canRelease = !authLoading && hasPermission('release:product_batches');
    const [expiringSoon, setExpiringSoon] = useState(false);
    const [showCreate, setShowCreate] = useState(false);
    const [batchForm, setBatchForm] = useState<BatchForm>(emptyBatchForm);
    const releaseReason = batchForm.reason.trim();
    const invalidRelease = batchForm.status === 'RELEASED' && (!canRelease || !releaseReason || releaseReason.length > 1000);
    const [saving, setSaving] = useState(false);
    const submitting = useRef(false);
    const [receiptError, setReceiptError] = useState('');
    const [receiptSuccess, setReceiptSuccess] = useState('');
    const dialogRef = useRef<HTMLDialogElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const receiptErrorRef = useRef<HTMLParagraphElement>(null);

    useEffect(() => {
        if (!showCreate) return;
        const dialog = dialogRef.current;
        const trigger = triggerRef.current;
        if (dialog?.showModal) dialog.showModal();
        else dialog?.setAttribute('open', '');
        dialog?.querySelector<HTMLElement>('#receipt-title')?.focus();
        return () => { dialog?.close?.(); trigger?.focus(); };
    }, [showCreate]);

    useEffect(() => {
        if (saving) dialogRef.current?.querySelector<HTMLElement>('#receipt-title')?.focus();
    }, [saving]);

    useLayoutEffect(() => {
        if (receiptError) receiptErrorRef.current?.focus();
    }, [receiptError]);
    const traceOpener = useRef<HTMLButtonElement>(null);
    const [traceBatchId, setTraceBatchId] = useState<string | null>(null);
    const [auditBatchId, setAuditBatchId] = useState<string | null>(null);
    const queryClient = useQueryClient();

    const { data: batchesData, isPending: batchesPending, isPaused: batchesPaused, isError: batchError, error: batchFailure,
        isFetching: batchesFetching, refetch: refetchBatches, dataUpdatedAt: batchesUpdatedAt } = useGuardedRead({
        queryKey: ['batches', expiringSoon, scope], gcTime: 0, enabled: canTrace, retry: false,
        queryFn: () => batchesApi.getAll({ expiringSoon: expiringSoon || undefined }, permissions),
    });

    const { data: products, isError: productError, isPending: productsPending, error: productFailure,
        isPaused: productsPaused, isFetching: productsFetching, refetch: refetchProducts } = useGuardedRead({
        queryKey: ['inventory', 'products', 'batches', scope], gcTime: 0, enabled: canTrace, retry: false,
        queryFn: loadReceiptProductChoices,
    });

    // Both sources include SKU and name. Each denial stays active until that
    // same source is read successfully, including after an unrelated 5xx.
    const batchDenied = isReportAccessDenied(batchFailure);
    const productDenied = isReportAccessDenied(productFailure);
    const denied = !canTrace || batchDenied || productDenied;
    const batches: ProductBatch[] = !denied && !batchError ? batchesData?.data || [] : [];
    const tracedBatch = batches.find(batch => batch.id === traceBatchId);
    const review = useCatalogCreationReview('批次', scope, denied);
    const choicesReady = !denied && !productsPaused && !productsPending && !productsFetching && !productError;
    const productList = choicesReady ? products || [] : [];
    const selectedProduct = productList.some(product => product.id === batchForm.productId);
    // A queued read can still have a previous successful result. Keep the draft, but
    // require both sources to finish before either a button or a form submit can post.
    const receiptPaused = batchesPaused || productsPaused;
    const receiptReading = productsPending || productsFetching || batchesPending || batchesFetching;
    const showReadStatus = !saving && !review.blocked && !denied;
    const submitDisabled = saving || review.blocked || denied || !canReceive || receiptPaused
        || receiptReading || batchError || productError || !selectedProduct || invalidRelease;
    const retryChoices = <button type="button" className="btn btn-ghost" disabled={productsPaused || productsFetching || saving}
        onClick={() => void refetchProducts()}>重新載入商品</button>;

    function openCreate() {
        if (!canReceive || denied || submitting.current || review.blocked) return;
        setBatchForm(emptyBatchForm);
        setReceiptError('');
        setReceiptSuccess('');
        setShowCreate(true);
    }

    function closeCreate() {
        setShowCreate(false);
        setBatchForm(emptyBatchForm);
        setReceiptError('');
    }

    function requestClose() {
        if (!submitting.current) closeCreate();
    }

    useLayoutEffect(() => {
        if (batchDenied || !canTrace) closeCreate();
        if (denied || batchError || batchesPaused) setTraceBatchId(null);
        if (denied || batchError) setAuditBatchId(null);
        if (denied) {
            setReceiptSuccess('');
            setReceiptError('');
        }
    }, [denied, batchDenied, batchError, canTrace, batchesPaused]);

    async function handleCreate(e: React.FormEvent) {
        e.preventDefault();
        if (submitting.current || !showCreate || submitDisabled) return;
        const payload = {
            productId: batchForm.productId,
            batchNumber: batchForm.batchNumber,
            expiryDate: `${batchForm.expiryDate}T00:00:00.000Z`,
            quantity: Number(batchForm.quantity),
            costPrice: Number(batchForm.costPrice),
            status: batchForm.status,
            ...(batchForm.status === 'RELEASED' ? { reason: releaseReason } : {}),
        };
        if (!createProductBatchSchema.body.safeParse(payload).success) {
            setReceiptError('請確認商品、批號、效期、數量及進貨成本。');
            return;
        }
        if (!review.begin()) return;
        submitting.current = true;
        setSaving(true);
        setReceiptError('');
        try {
            await batchesApi.create(payload);
            if (!review.settle(false)) return;
            closeCreate();
            setReceiptSuccess('批次進貨已登記。請核對批號與庫存，無需重複登記。');
            queryClient.invalidateQueries({ queryKey: ['batches'] });
            queryClient.invalidateQueries({ queryKey: ['inventory', 'products'] });
        } catch (err) {
            const unknown = createResultUnknown(err);
            if (!review.settle(unknown)) return;
            const response = (err as ApiError | null)?.response;
            setReceiptError(response?.status === 403 ? '權限不足，無法登記進貨或初次放行。請洽有權限的管理者。'
                : `${response?.data?.error?.message || '未能確認收貨成功。請先核對批次與庫存，再決定是否重新登記。'}${unknown ? ' 結果尚未確認，請勿直接重送。請記下批號並取消表單，回清單核對批次與庫存。' : ''}`);
        } finally {
            submitting.current = false;
            if (review.active.current) setSaving(false);
        }
    }

    async function handleDelete(id: string, batchNumber: string) {
        if (!confirm(`確定要刪除批號「${batchNumber}」嗎？`)) return;
        try {
            await batchesApi.delete(id);
            queryClient.invalidateQueries({ queryKey: ['batches'] });
        } catch (err) {
            const message = (err as ApiError).response?.data?.error?.message || 'Failed to delete batch';
            alert(message);
        }
    }

    return (
        <div className="batch-list-page">
            <header className="page-header">
                <div>
                    <h1 className="page-title">批號效期管理</h1>
                    <p className="page-subtitle">管理商品批號與效期，追蹤庫存有效期限</p>
                </div>
                <button ref={triggerRef} className="btn btn-primary" onClick={openCreate} disabled={!canReceive || denied || saving || review.blocked}>+ 登記批次進貨</button>
            </header>
            <section className="batch-toolbar" aria-label="批次篩選">
                <div className="batch-filters">
                    <button className="btn btn-ghost" disabled={denied} aria-pressed={!expiringSoon} onClick={() => setExpiringSoon(false)}>全部</button>
                    <button className="btn btn-ghost" disabled={denied} aria-pressed={expiringSoon} onClick={() => setExpiringSoon(true)}>到期／30天內需處理</button>
                </div>
                <p className="batch-help">效期與驗收分開判斷；隔離、封鎖或到期批次不可出庫。</p>
            </section>
            {!showCreate && <CatalogCreationReview {...review.notice} key={JSON.stringify([expiringSoon, denied])}
                hint="請切到全部批次，再按原商品、批號與效期核對進貨和庫存。"
                canReview={canReceive && canTrace && !denied && !expiringSoon && !batchesPaused} fetching={batchesFetching}
                reload={refetchBatches} visibleAt={!batchError && !batchesPaused && batchesData ? batchesUpdatedAt : undefined} />}
            {!denied && receiptSuccess && <p className="batch-message" role="status">{receiptSuccess}</p>}
            {!canTrace && <p role="alert">權限不足，無法讀取商品與批次。</p>}
            {canTrace && productDenied && !showCreate && <div className="batch-message batch-message-error">
                <p role="alert">權限不足，無法讀取商品。已暫停顯示批次資料。</p>{retryChoices}</div>}
            {!authLoading && !canReceive && <p className="batch-message">缺少登記進貨權限，請洽有權限的管理者。</p>}

            <div className="batch-list-heading">
                <h2 id="batch-table-title">{expiringSoon ? '需處理批次' : '批次清單'}</h2>
                <span>{!denied && !batchError && !batchesPaused && !batchesPending && `${batches.length} 筆（本次載入）`}</span>
            </div>
            {!denied && batchesFetching && !batchesPending && <p className="batch-message" role="status">正在更新批次資料，以下為上次載入結果；更新完成後可操作。</p>}
            <p id="batch-scroll-hint" className="batch-help">欄位較多時，可在表格內左右捲動；鍵盤可聚焦表格後使用方向鍵。</p>
            <div className="card table-container" role="region" aria-labelledby="batch-table-title" aria-describedby="batch-scroll-hint" tabIndex={0} aria-busy={batchesFetching}>
                {!canTrace ? null : batchesPaused && !denied ? (
                    <div className="batch-empty"><p role="alert">批次查詢已暫停。連線恢復後會重新讀取，請稍後核對批號與數量。</p></div>
                ) : batchError ? <div className="batch-empty">
                    <p role="alert">{batchDenied ? '權限不足，無法讀取批次資料。請洽有權限的管理者。' : '無法載入批次資料，請重新整理後再試。'}{batchesData && '先前結果已過期，暫停顯示。'}</p>
                    <button type="button" className="btn btn-ghost" onClick={() => void refetchBatches()} disabled={batchesPaused || batchesFetching}>重新載入批次</button>
                </div> : denied ? null : batchesPending ? (
                    <div className="batch-empty"><p role="status">正在載入批次資料…</p></div>
                ) : batches.length === 0 ? (
                    <div className="batch-empty"><p role="status">{expiringSoon ? '目前沒有到期或 30 天內需處理的批次，可切換「全部」查看。' : '目前沒有批號資料。'}</p></div>
                ) : (
                    <table className="table">
                        <thead>
                            <tr>
                                <th scope="col">批號</th>
                                <th scope="col">商品名稱</th>
                                <th scope="col">到期日</th>
                                <th scope="col">狀態</th>
                                <th scope="col" className="batch-numeric">剩餘數量</th>
                                <th scope="col" className="batch-numeric">進貨成本</th>
                                <th scope="col" className="batch-numeric">操作</th>
                            </tr>
                        </thead>
                        <tbody>
                            {batches.map((batch) => {
                                    const { label, badgeClass } = getExpiryStatus(batch.expiryDate);
                                    return (
                                        <tr key={batch.id}>
                                            <td>
                                                <div className="batch-number">
                                                    {batch.batchNumber}
                                                </div>
                                            </td>
                                            <td>
                                                <div className="batch-product-name">{batch.product?.name || '-'}</div>
                                                <div className="batch-sku">{batch.product?.sku}</div>
                                            </td>
                                            <td>
                                                {new Date(batch.expiryDate).toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' })}
                                            </td>
                                            <td className="batch-status">
                                                <span className={`badge ${badgeClass}`}>{label}</span>
                                                <span className="badge">{batch.status === 'RELEASED' ? '已驗收' : batch.status === 'BLOCKED' ? '封鎖' : '待驗收隔離'}</span>
                                            </td>
                                            <td className="batch-numeric">{batch.quantity.toLocaleString()}</td>
                                            <td className="batch-numeric">{batch.costPrice == null ? '未提供' : '$' + Number(batch.costPrice).toLocaleString('zh-TW', { maximumFractionDigits: 4 })}</td>
                                            <td className="batch-row-actions">
                                                <button type="button" className="btn btn-ghost"
                                                    ref={batch === tracedBatch ? traceOpener : undefined}
                                                    disabled={batchesFetching || !canTrace} onClick={() => setTraceBatchId(batch.id)}>
                                                    來源／售出分攤
                                                </button>
                                                <button type="button" className="btn btn-ghost" disabled={batchesFetching} onClick={() => setAuditBatchId(batch.id)}>更正／歷史</button>
                                                <button
                                                    className="btn btn-danger btn-sm"
                                                    disabled={batchesFetching || !permissions.includes('update:products')}
                                                    onClick={() => handleDelete(batch.id, batch.batchNumber)}
                                                >
                                                    刪除
                                                </button>
                                            </td>
                                        </tr>
                                    );
                            })}
                        </tbody>
                    </table>
                )}
            </div>

            {!batchError && auditBatchId && batches.find(batch => batch.id === auditBatchId) && <BatchAuditPanel key={auditBatchId} scope={scope} permissions={permissions} batch={batches.find(batch => batch.id === auditBatchId)!} onClose={() => setAuditBatchId(null)} />}

            {tracedBatch && <BatchTraceDialog key={tracedBatch.id} batch={tracedBatch} openerRef={traceOpener} onClose={() => setTraceBatchId(null)} />}

            {showCreate && canTrace && !batchDenied && (
                <div className="modal-overlay" onClick={requestClose}>
                    <dialog ref={dialogRef} className="modal-content card receipt-dialog" aria-labelledby="receipt-title" aria-describedby="receipt-description" aria-modal="true" onKeyDown={e => {
                        if (e.key !== 'Tab') return;
                        const controls = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]'));
                        const first = controls[0];
                        const last = controls[controls.length - 1];
                        if (!first) { e.preventDefault(); e.currentTarget.querySelector<HTMLElement>('#receipt-title')?.focus(); return; }
                        const active = document.activeElement;
                        if (e.shiftKey && (active === first || !controls.some(control => control === active))) { e.preventDefault(); last.focus(); }
                        else if (!e.shiftKey && (active === last || !controls.some(control => control === active))) { e.preventDefault(); first.focus(); }
                    }} onCancel={e => { e.preventDefault(); requestClose(); }} onClick={e => {
                        e.stopPropagation();
                        if (e.target !== e.currentTarget) return;
                        const bounds = e.currentTarget.getBoundingClientRect();
                        if (e.clientX < bounds.left || e.clientX > bounds.right || e.clientY < bounds.top || e.clientY > bounds.bottom) requestClose();
                    }}>
                        <h2 id="receipt-title" className="modal-title" tabIndex={-1}>登記批次進貨</h2>
                        <p id="receipt-description" className="batch-message">登記後同步增加商品與批次帳量。未驗收的商品保持隔離，不可出庫；到期當日不可出庫。</p>
                        {saving && <p role="status" className="batch-message">正在登記，請稍候；完成前暫停編輯與取消。</p>}
                        {showReadStatus && (receiptPaused
                            ? <p role="alert" className="batch-message">收貨資料查詢已暫停。草稿已保留，連線恢復後會重新讀取，不會自動登記。</p>
                            : batchError ? <div className="batch-message batch-message-error">
                                <p role="alert">無法核對批次。草稿已保留，請重新讀取後再登記。</p>
                                <button type="button" className="btn btn-ghost" disabled={batchesFetching}
                                    onClick={() => {
                                        dialogRef.current?.querySelector<HTMLElement>('#receipt-title')?.focus();
                                        void refetchBatches();
                                    }}>重新核對批次</button>
                            </div> : receiptReading && <p role="status" className="batch-message">
                                {productsPending ? '正在載入可收貨商品…' : '正在核對批次與可收貨商品…'}
                            </p>)}
                        {productError && (productDenied || !productsPaused) && <div className="batch-message batch-message-error"><p role="alert">{productDenied ? '權限不足，無法讀取商品。請洽有權限的管理者。' : '無法載入商品，請重新整理後再試。'} 草稿已保留。</p>{retryChoices}</div>}
                        {choicesReady && batchForm.productId && !selectedProduct &&
                            <p role="alert">原選擇不在目前商品清單，請重新核對商品。</p>}
                        {choicesReady && productList.length === 0 && <p className="batch-message" role="status">目前沒有可收貨商品，請先建立商品資料。</p>}
                        {!receiptError && review.uncertain && <UnconfirmedCreation />}
                        {receiptError && <p ref={receiptErrorRef} id="receipt-error" tabIndex={-1} className="batch-message batch-message-error" role="alert">{receiptError} 草稿已保留。</p>}
                        <form onSubmit={handleCreate} aria-busy={saving} aria-describedby={receiptError ? 'receipt-error' : undefined}>
                            <fieldset disabled={saving || review.blocked || denied} className="receipt-fields">
                            <legend>收貨資料（除驗收狀態外皆必填）</legend>
                            <div className="receipt-form-grid">
                                <div className="input-group">
                                    <label className="input-label" htmlFor="receipt-product">商品</label>
                                    <select
                                        id="receipt-product"
                                        disabled={!choicesReady || productList.length === 0}
                                        className="input-field"
                                        required
                                        value={selectedProduct ? batchForm.productId : ''}
                                        onChange={(e) => setBatchForm({ ...batchForm, productId: e.target.value })}
                                    >
                                        <option value="">選擇商品</option>
                                        {productList.map((p) => (
                                            <option key={p.id} value={p.id}>
                                                {p.sku} - {p.name}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="receipt-batch">批號</label>
                                    <input
                                        id="receipt-batch"
                                        className="input-field"
                                        type="text"
                                        required
                                        placeholder="例：BATCH-20260101"
                                        value={batchForm.batchNumber}
                                        onChange={(e) => setBatchForm({ ...batchForm, batchNumber: e.target.value })}
                                    />
                                </div>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="receipt-expiry">到期日</label>
                                    <input
                                        id="receipt-expiry"
                                        aria-describedby="receipt-expiry-help"
                                        className="input-field"
                                        type="date"
                                        required
                                        value={batchForm.expiryDate}
                                        onChange={(e) => setBatchForm({ ...batchForm, expiryDate: e.target.value })}
                                    />
                                    <p id="receipt-expiry-help" className="batch-help">以台北日期判斷效期，到期當日不可出庫。</p>
                                </div>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="receipt-quantity">數量</label>
                                    <input
                                        id="receipt-quantity"
                                        inputMode="numeric"
                                        className="input-field"
                                        type="number"
                                        min="1"
                                        step="1"
                                        required
                                        value={batchForm.quantity}
                                        onChange={(e) => setBatchForm({ ...batchForm, quantity: e.target.value })}
                                    />
                                </div>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="receipt-cost">進貨成本</label>
                                    <input
                                        id="receipt-cost"
                                        inputMode="decimal"
                                        className="input-field"
                                        type="number"
                                        min="0.0001"
                                        max="99999999.9999"
                                        step="0.0001"
                                        required
                                        value={batchForm.costPrice}
                                        onChange={(e) => setBatchForm({ ...batchForm, costPrice: e.target.value })}
                                    />
                                </div>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="receipt-status">驗收狀態</label>
                                    <select id="receipt-status" aria-describedby="receipt-status-help" className="input-field" value={batchForm.status} onChange={(e) => {
                                        const status = e.target.value;
                                        if (status === 'QUARANTINE' || status === 'RELEASED' || status === 'BLOCKED') setBatchForm({ ...batchForm, status });
                                    }}>
                                        <option value="QUARANTINE">待驗收隔離</option>
                                        <option value="RELEASED" disabled={!canRelease}>已驗收可售</option>
                                        <option value="BLOCKED">封鎖</option>
                                    </select>
                                    <p id="receipt-status-help" className="batch-help">{!canRelease ? '缺少初次放行權限，可先登記待驗收隔離或封鎖批次，再洽有權限者驗收放行。' : '預設隔離；已驗收可售需要獨立放行權限與原因。'}</p>
                                </div>
                                {batchForm.status === 'RELEASED' && <div className="input-group receipt-wide">
                                    <label className="input-label" htmlFor="receipt-reason">初次放行原因（必填）</label>
                                    <textarea id="receipt-reason" aria-describedby="receipt-reason-help receipt-reason-validation" aria-invalid={invalidRelease} rows={3} className="input-field" required maxLength={1000} value={batchForm.reason} onChange={e => setBatchForm({ ...batchForm, reason: e.target.value })} />
                                    <p id="receipt-reason-help" className="batch-help">請記錄本次驗收與放行依據；原因會與收貨一併保存至稽核歷史。</p>
                                    <p id="receipt-reason-validation" className="batch-help">{invalidRelease ? '請填寫 1–1000 字的放行原因，且需具備初次放行權限。' : `${releaseReason.length} / 1000 字`}</p>
                                </div>}
                            </div>
                            </fieldset>
                            <div className="modal-actions receipt-actions">
                                {showReadStatus && (receiptPaused || batchError || productError) && <p className="batch-help">
                                    {receiptPaused ? '查詢暫停，連線恢復前無法登記。' : '請回表單上方重新讀取，草稿已保留。'}
                                </p>}
                                <button type="button" className="btn btn-ghost" onClick={requestClose} disabled={saving}>取消</button>
                                <button type="submit" className="btn btn-primary" disabled={submitDisabled}>
                                    {saving ? '登記中...' : '登記進貨'}
                                </button>
                            </div>
                        </form>
                    </dialog>
                </div>
            )}
        </div>
    );
}
