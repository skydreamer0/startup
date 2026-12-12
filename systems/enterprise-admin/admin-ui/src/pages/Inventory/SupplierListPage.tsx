import { useReaderFocusReveal } from '../useReaderFocusReveal';
import '../ReaderControls.css';
import { useEffect, useRef, useState } from 'react';
import ReportReadNotice, { isReportAccessDenied } from '../../components/ReportReadNotice';
import { useQueryClient } from '@tanstack/react-query';
import { useReaderSession } from '../../hooks/useReaderSession';
import { useGuardedRead } from '../../hooks/useGuardedRead';
import { inventoryApi, Supplier } from '../../api/inventory';
import { catalogParams, createSupplierSchema, updateSupplierSchema } from '../../../../packages/contracts/src/v1/catalog';
import { CatalogCreationReview, createResultUnknown, UnconfirmedCreation, useCatalogWriteReview } from './useCatalogCreationReview';

type SupplierForm = {
    name: string;
    contactName: string;
    email: string;
    phone: string;
    address: string;
    deliveryReliability: string;
    defectRate: string;
};

type ApiError = {
    response?: {
        data?: {
            error?: {
                message?: string;
            };
        };
    };
};

const emptySupplierForm: SupplierForm = {
    name: '',
    contactName: '',
    email: '',
    phone: '',
    address: '',
    deliveryReliability: '',
    defectRate: '',
};

export default function SupplierListPage() {
    const { user, loading, scope } = useReaderSession();
    if (loading) return null;
    if (!user?.permissions.includes('read:suppliers')) return <p role="alert">無法讀取供應商，請確認權限。</p>;
    return <ScopedSuppliers key={scope} scope={scope} permissions={user.permissions} />;
}

function ScopedSuppliers({ scope, permissions }: { scope: string; permissions: readonly string[] }) {
    const canCreate = permissions.includes('create:suppliers');
    const canUpdate = permissions.includes('update:suppliers');
    const readerFocus = useReaderFocusReveal();
    const [showCreate, setShowCreate] = useState(false);
    const [editSupplier, setEditSupplier] = useState<Supplier | null>(null);
    const [supplierForm, setSupplierForm] = useState<SupplierForm>(emptySupplierForm);
    const [draftOwner, setDraftOwner] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const sending = useRef(false);
    const queryClient = useQueryClient();

    const {
        data: suppliersData, isPending: loading, isFetching, isError: failed, error, refetch, readerId, dataUpdatedAt,
    } = useGuardedRead({
        queryKey: ['inventory', 'suppliers', scope],
        queryFn: ({ signal }) => inventoryApi.getSuppliers(signal),
        retry: false,
    });

    const accessDenied = isReportAccessDenied(error);
    const review = useCatalogWriteReview('供應商', scope, accessDenied);
    const visibleData = accessDenied ? undefined : suppliersData;
    const suppliers: Supplier[] = visibleData ?? [];
    // A denied read must not retain a contact-bearing edit draft on screen or restore it later.
    // This is display cleanup only; API mutation authorization remains unchanged.
    useEffect(() => {
        if (!accessDenied) return;
        setShowCreate(false); setEditSupplier(null); setSupplierForm(emptySupplierForm);
    }, [accessDenied]);
    useEffect(() => {
        setShowCreate(false); setEditSupplier(null); setSupplierForm(emptySupplierForm); setDraftOwner(null);
    }, [readerId]);

    function openCreate() {
        if (!canCreate || accessDenied || sending.current || review.blocked) return;
        setDraftOwner(readerId);
        setEditSupplier(null);
        setSupplierForm(emptySupplierForm);
        setShowCreate(true);
    }

    function openEdit(supplier: Supplier) {
        if (!canUpdate || accessDenied || sending.current || review.blocked || failed || isFetching) return;
        setDraftOwner(readerId);
        setShowCreate(false);
        setEditSupplier(supplier);
        setSupplierForm({
            name: supplier.name,
            contactName: supplier.contactName || '',
            email: supplier.email || '',
            phone: supplier.phone || '',
            address: supplier.address || '',
            deliveryReliability: supplier.deliveryReliability == null ? '' : String(supplier.deliveryReliability),
            defectRate: supplier.defectRate == null ? '' : String(supplier.defectRate),
        });
    }

    function closeModal() {
        setShowCreate(false);
        setEditSupplier(null);
        setSupplierForm(emptySupplierForm);
    }

    function requestClose() {
        if (!sending.current) closeModal();
    }

    async function saveSupplier(e: React.FormEvent) {
        e.preventDefault();
        if (sending.current || saving || accessDenied || draftOwner !== readerId || review.blocked
            || (editSupplier ? !canUpdate : !canCreate || !showCreate)) return;
        const payload: Partial<Supplier> = {
            name: supplierForm.name.trim(),
            contactName: supplierForm.contactName.trim() || null,
            email: supplierForm.email.trim(),
            phone: supplierForm.phone.trim() || null,
            address: supplierForm.address.trim() || null,
            deliveryReliability: supplierForm.deliveryReliability === '' ? null : Number(supplierForm.deliveryReliability),
            defectRate: supplierForm.defectRate === '' ? null : Number(supplierForm.defectRate),
        };

        const schema = editSupplier ? updateSupplierSchema : createSupplierSchema;
        if (!schema.safeParse(payload).success || (editSupplier && !catalogParams.safeParse({ id: editSupplier.id }).success)) {
            alert('請確認供應商名稱、電子郵件及其他欄位格式。');
            return;
        }
        const operation = editSupplier ? review.edit : review.create;
        if (!operation.begin()) return;
        sending.current = true;
        setSaving(true);

        try {
            if (editSupplier) {
                await inventoryApi.updateSupplier(editSupplier.id, payload);
            } else {
                await inventoryApi.createSupplier(payload);
            }
            if (!operation.settle(false)) return;
            closeModal();
            queryClient.invalidateQueries({ queryKey: ['inventory', 'suppliers'] });
        } catch (err) {
            const unknown = createResultUnknown(err);
            if (!operation.settle(unknown)) return;
            const message = !unknown ? (err as ApiError).response?.data?.error?.message || '無法保存供應商，請確認輸入與權限。'
                : editSupplier ? '供應商變更結果未確認。請核對原紀錄與修改內容，勿重送。'
                    : '無法確認儲存結果，請先重新查詢供應商，避免重複建立。';
            alert(message);
        } finally {
            sending.current = false;
            if (operation.active.current) setSaving(false);
        }
    }

    const modalTitle = editSupplier ? 'Edit Supplier' : 'Add Supplier';

    return (
        <div {...readerFocus} className="admin-reader-page">
            <header className="page-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                    <h1 className="page-title">Suppliers Management</h1>
                    <p className="page-subtitle">
                        {visibleData
                            ? failed ? `Last loaded: ${suppliers.length} suppliers` : `${suppliers.length} active suppliers`
                            : loading ? 'Loading suppliers...' : 'Supplier list unavailable'}
                    </p>
                </div>
                <button className="btn btn-primary" onClick={openCreate} disabled={accessDenied || !canCreate || saving || review.blocked}>Add Supplier</button>
            </header>

            {!showCreate && !editSupplier && <CatalogCreationReview {...review.notice}
                key={JSON.stringify([accessDenied, review.edit.blocked])}
                hint={review.edit.blocked ? '請核對同一供應商的原紀錄及編輯後的內容。' : '請以原供應商名稱和聯絡資訊核對清單。'}
                canReview={(review.edit.blocked ? canUpdate : canCreate) && !accessDenied} fetching={isFetching} reload={refetch}
                visibleAt={!failed && visibleData ? dataUpdatedAt : undefined} />}

            <ReportReadNotice label="供應商清單" isError={failed} error={error}
                hasData={visibleData !== undefined} isFetching={isFetching} onRetry={() => { void refetch({ cancelRefetch: false }); }} />

            <div className="table-container reader-table-scroll" role="region" aria-label="供應商清單表" tabIndex={0}>
                {loading ? (
                    <div role="status">Loading suppliers...</div>
                ) : visibleData === undefined || (failed && suppliers.length === 0) ? null : (
                    <table className="table">
                        <thead>
                            <tr>
                                <th>Company Name</th>
                                <th>Contact Person</th>
                                <th>Phone / Email</th>
                                <th>Delivery Reliability (%)</th>
                                <th>Defect Rate (%)</th>
                                <th style={{ textAlign: 'right' }}>Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            {suppliers.length === 0 ? (
                                <tr>
                                    <td colSpan={6} style={{ textAlign: 'center', padding: '40px', color: 'var(--text-muted)' }}>
                                        No suppliers found
                                    </td>
                                </tr>
                            ) : (
                                suppliers.map((s) => (
                                    <tr key={s.id}>
                                        <td style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{s.name}</td>
                                        <td className="text-muted">{s.contactName || '--'}</td>
                                        <td>
                                            <div style={{ fontSize: '13px', color: 'var(--text-primary)' }}>{s.phone || '--'}</div>
                                            <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{s.email || '--'}</div>
                                        </td>
                                        <td>
                                            {s.deliveryReliability != null ? (
                                                <span className={`badge ${s.deliveryReliability < 90 ? 'badge-danger' : 'badge-success'}`}>
                                                    {s.deliveryReliability}%
                                                </span>
                                            ) : <span className="text-muted">--</span>}
                                        </td>
                                        <td>
                                            {s.defectRate != null ? (
                                                <span className={`badge ${s.defectRate > 2 ? 'badge-danger' : 'badge-success'}`}>
                                                    {s.defectRate}%
                                                </span>
                                            ) : <span className="text-muted">--</span>}
                                        </td>
                                        <td style={{ textAlign: 'right' }}>
                                            <button className="btn btn-ghost btn-sm" onClick={() => openEdit(s)} disabled={!canUpdate || review.blocked || failed || isFetching}>Edit</button>
                                        </td>
                                    </tr>
                                ))
                            )}
                        </tbody>
                    </table>
                )}
            </div>

            {!accessDenied && draftOwner === readerId && (showCreate || editSupplier) && (
                <div className="modal-overlay" onClick={requestClose}>
                    <div className="modal-content card" onClick={(e) => e.stopPropagation()}>
                        <h2 className="modal-title">{modalTitle}</h2>
                        {review.uncertain && <UnconfirmedCreation />}
                        <form onSubmit={saveSupplier} aria-busy={saving}>
                            <fieldset className="login-form" disabled={saving || review.blocked}
                                style={{ margin: 0, border: 0, padding: 0, minWidth: 0 }}>
                                <div className="input-group">
                                    <label className="input-label">Company Name</label>
                                    <input className="input-field" required value={supplierForm.name}
                                        onChange={(e) => setSupplierForm({ ...supplierForm, name: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">Contact Person</label>
                                    <input className="input-field" value={supplierForm.contactName}
                                        onChange={(e) => setSupplierForm({ ...supplierForm, contactName: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">Email</label>
                                    <input className="input-field" type="email" value={supplierForm.email}
                                        onChange={(e) => setSupplierForm({ ...supplierForm, email: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">Phone</label>
                                    <input className="input-field" value={supplierForm.phone}
                                        onChange={(e) => setSupplierForm({ ...supplierForm, phone: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">Address</label>
                                    <input className="input-field" value={supplierForm.address}
                                        onChange={(e) => setSupplierForm({ ...supplierForm, address: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">Delivery Reliability (%)</label>
                                    <input className="input-field" type="number" min="0" max="100" step="0.01" value={supplierForm.deliveryReliability}
                                        onChange={(e) => setSupplierForm({ ...supplierForm, deliveryReliability: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">Defect Rate (%)</label>
                                    <input className="input-field" type="number" min="0" max="100" step="0.01" value={supplierForm.defectRate}
                                        onChange={(e) => setSupplierForm({ ...supplierForm, defectRate: e.target.value })} />
                                </div>
                            </fieldset>
                            <div className="modal-actions">
                                <button type="button" className="btn btn-ghost" disabled={saving} onClick={requestClose}>Cancel</button>
                                <button type="submit" className="btn btn-primary" disabled={saving || review.blocked}>
                                    {saving ? 'Saving...' : editSupplier ? 'Save Changes' : 'Create Supplier'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}
