import { useReaderFocusReveal } from '../useReaderFocusReveal';
import '../ReaderControls.css';
import { useEffect, useState } from 'react';
import ReportReadNotice, { isReportAccessDenied } from '../../components/ReportReadNotice';
import { useQueryClient } from '@tanstack/react-query';
import { useReaderSession } from '../../hooks/useReaderSession';
import { useGuardedRead } from '../../hooks/useGuardedRead';
import { inventoryApi, Supplier } from '../../api/inventory';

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
    const queryClient = useQueryClient();

    const {
        data: suppliersData, isPending: loading, isFetching, isError: failed, error, refetch, readerId,
    } = useGuardedRead({
        queryKey: ['inventory', 'suppliers', scope],
        queryFn: ({ signal }) => inventoryApi.getSuppliers(signal),
        retry: false,
    });

    const accessDenied = isReportAccessDenied(error);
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
        if (!canCreate || accessDenied) return;
        setDraftOwner(readerId);
        setEditSupplier(null);
        setSupplierForm(emptySupplierForm);
        setShowCreate(true);
    }

    function openEdit(supplier: Supplier) {
        if (!canUpdate || accessDenied) return;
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

    async function saveSupplier(e: React.FormEvent) {
        e.preventDefault();
        if (saving || accessDenied || draftOwner !== readerId || (editSupplier ? !canUpdate : !canCreate)) return;
        setSaving(true);
        const payload: Partial<Supplier> = {
            name: supplierForm.name.trim(),
            contactName: supplierForm.contactName.trim() || null,
            email: supplierForm.email.trim(),
            phone: supplierForm.phone.trim() || null,
            address: supplierForm.address.trim() || null,
            deliveryReliability: supplierForm.deliveryReliability === '' ? null : Number(supplierForm.deliveryReliability),
            defectRate: supplierForm.defectRate === '' ? null : Number(supplierForm.defectRate),
        };

        try {
            if (editSupplier) {
                await inventoryApi.updateSupplier(editSupplier.id, payload);
            } else {
                await inventoryApi.createSupplier(payload);
            }
            closeModal();
            queryClient.invalidateQueries({ queryKey: ['inventory', 'suppliers'] });
        } catch (err) {
            const message = (err as ApiError).response?.data?.error?.message || '無法確認儲存結果，請先重新查詢供應商，避免重複建立。';
            alert(message);
        } finally {
            setSaving(false);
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
                <button className="btn btn-primary" onClick={openCreate} disabled={accessDenied || !canCreate}>Add Supplier</button>
            </header>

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
                                            <button className="btn btn-ghost btn-sm" onClick={() => openEdit(s)} disabled={!canUpdate}>Edit</button>
                                        </td>
                                    </tr>
                                ))
                            )}
                        </tbody>
                    </table>
                )}
            </div>

            {!accessDenied && draftOwner === readerId && (showCreate || editSupplier) && (
                <div className="modal-overlay" onClick={closeModal}>
                    <div className="modal-content card" onClick={(e) => e.stopPropagation()}>
                        <h2 className="modal-title">{modalTitle}</h2>
                        <form onSubmit={saveSupplier}>
                            <div className="login-form">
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
                            </div>
                            <div className="modal-actions">
                                <button type="button" className="btn btn-ghost" onClick={closeModal}>Cancel</button>
                                <button type="submit" className="btn btn-primary" disabled={saving}>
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
