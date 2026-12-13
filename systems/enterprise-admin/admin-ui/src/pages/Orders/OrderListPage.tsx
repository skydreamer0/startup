import { Fragment, lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useGuardedRead } from '../../hooks/useGuardedRead';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import './Reservations.css';
import { ordersApi, Order } from '../../api/orders';
import { crmApi, Customer } from '../../api/crm';
import { inventoryApi, Product } from '../../api/inventory';
import { excelApi } from '../../api/excel';
import { OrderNotice, recoverOrder, submitOrder } from '../../api/generalOrders';
import { orderPointers, samePointer, type OrderPointer } from '../../lib/orderPointers';
import { useReaderSession } from '../../hooks/useReaderSession';
import PlanGate from '../../components/PlanGate';

const ReservationPage = lazy(() => import('./ReservationPage'));

type OrderForm = {
    customerId: string;
    productId: string;
    quantity: string;
    shippingAddress: string;
};

const emptyOrderForm: OrderForm = {
    customerId: '',
    productId: '',
    quantity: '1',
    shippingAddress: '',
};

export default function OrderListPage() {
    const { user, loading, scope } = useReaderSession();
    const [params] = useSearchParams();
    if (loading) return null;
    if (!user?.permissions.includes('read:orders')) return <p role="alert">無法讀取訂單，請確認權限。</p>;
    const reservations = params.get('view') === 'reservations';
    const canReserve = user.permissions.includes('read:products');
    return <>
        {canReserve && <nav className="rv-nav" aria-label="訂單作業">
            <Link aria-current={!reservations ? 'page' : undefined} to="/orders">銷售訂單</Link>
            <Link aria-current={reservations ? 'page' : undefined} to="/orders?view=reservations">預訂保留</Link>
        </nav>}
        {reservations
            ? canReserve
                ? <Suspense fallback={<p role="status">正在開啟預訂保留…</p>}><ReservationPage key={scope} /></Suspense>
                : <p role="alert">無法讀取預訂保留，請確認商品權限。</p>
            : <ScopedOrders key={scope} scope={scope} actorId={user.id} permissions={user.permissions} />}
    </>;
}

function ScopedOrders({ scope, actorId, permissions }: { scope: string; actorId: string; permissions: readonly string[] }) {
    const canReadContacts = permissions.includes('read:crm');
    const canCreate = canReadContacts && permissions.includes('create:orders') && permissions.includes('read:products');
    const [statusFilter, setStatusFilter] = useState('');
    const [showCreate, setShowCreate] = useState(false);
    const [orderForm, setOrderForm] = useState<OrderForm>(emptyOrderForm);
    const [saving, setSaving] = useState(false);
    const sending = useRef(false);
    // ScopedOrders is keyed by actor, grant set and login generation.
    const activeAttempt = useRef<AbortController | null>(null);
    useLayoutEffect(() => () => activeAttempt.current?.abort(), []);
    const [detailId, setDetailId] = useState<string | null>(null);
    const [pending, setPending] = useState<OrderPointer | null>(null);
    const [storage, setStorage] = useState<'loading' | 'ready' | 'unavailable'>('loading');
    const [checked, setChecked] = useState(false);
    const [confirmedId, setConfirmedId] = useState('');
    const canInspect = permissions.includes('create:orders');
    useEffect(() => {
        if (!canInspect) return;
        let current = true;
        void orderPointers.read(actorId).then(row => {
            if (current) { setPending(row); setStorage('ready'); }
        }).catch(() => { if (current) setStorage('unavailable'); });
        return () => { current = false; };
    }, [actorId, canInspect]);
    const [feedback, setFeedback] = useState('');
    const [exportFrom, setExportFrom] = useState('');
    const [exportTo, setExportTo] = useState('');
    const queryClient = useQueryClient();

    const exportMutation = useMutation({
        mutationFn: () => excelApi.exportOrders(exportFrom || undefined, exportTo || undefined),
        onError: (err) => alert(err instanceof Error ? err.message : 'Export failed'),
    });

    const { data: ordersData, isLoading: loading, isError: orderError, refetch: reloadOrders } = useGuardedRead({
        queryKey: ['orders', statusFilter, scope],
        gcTime: 0,
        retry: false,
        queryFn: ({ signal }) => ordersApi.getOrders({ status: statusFilter || undefined }, permissions, signal),
    });

    const customersQuery = useGuardedRead({
        queryKey: ['crm', 'customers', 'orders', scope],
        enabled: showCreate && canCreate && !orderError,
        retry: false,
        queryFn: ({ signal }) => crmApi.getCustomers({}, signal),
        gcTime: 0,
    });

    const productsQuery = useGuardedRead({
        queryKey: ['inventory', 'products', 'orders', scope],
        gcTime: 0,
        enabled: showCreate && canCreate && !orderError,
        retry: false,
        queryFn: ({ signal }) => inventoryApi.getProducts(undefined, signal, permissions),
    });

    const orders: Order[] = orderError ? [] : ordersData?.data || [];
    const customers: Customer[] = customersQuery.data?.data || [];
    const products: Product[] = productsQuery.data?.data || [];
    const pickerError = customersQuery.isError || productsQuery.isError || orderError;
    const pickerBusy = customersQuery.isPending || productsQuery.isPending;
    const canSubmit = canCreate && !pickerError && !pickerBusy && storage === 'ready' && (!pending || checked)
        && customers.some(row => row.id === orderForm.customerId)
        && products.some(row => row.id === orderForm.productId);

    const getStatusBadgeClass = (status: string) => {
        switch (status) {
            case 'completed': return 'badge-success';
            case 'pending': return 'badge-warning';
            case 'cancelled': return 'badge-danger';
            default: return '';
        }
    };

    function openCreate() {
        if (sending.current || pending || storage !== 'ready' || orderError || !canCreate) return;
        setConfirmedId('');
        setFeedback('');
        setOrderForm(emptyOrderForm);
        setShowCreate(true);
    }

    function closeCreate() {
        if (sending.current) return;
        setShowCreate(false);
        setOrderForm(emptyOrderForm);
    }

    async function refreshPending() {
        try {
            const stored = await orderPointers.read(actorId);
            if (pending && (!stored || !samePointer(stored, pending))) {
                setOrderForm(emptyOrderForm);
                setShowCreate(false);
                setChecked(false);
                setFeedback('原命令已由其他分頁處理或本機紀錄已變更。請先核對門市訂單。');
            }
            setPending(stored);
            setStorage('ready');
        } catch {
            setStorage('unavailable');
        }
    }

    function confirmSaved(id: string) {
        setPending(null);
        setFeedback('');
        setConfirmedId(id);
        setStatusFilter('');
        setDetailId(id);
        setChecked(false);
        setShowCreate(false);
        setOrderForm(emptyOrderForm);
        void queryClient.invalidateQueries({ queryKey: ['orders'] });
        void queryClient.invalidateQueries({ queryKey: ['inventory', 'products'] });
        void queryClient.invalidateQueries({ queryKey: ['crm', 'customers'] });
    }

    async function checkOriginal() {
        if (sending.current || !pending || !canInspect) return;
        sending.current = true;
        const controller = new AbortController();
        activeAttempt.current = controller;
        setSaving(true);
        setChecked(false);
        setFeedback('');
        try {
            const receipt = await recoverOrder(actorId, pending, controller.signal);
            if (controller.signal.aborted) return;
            if (receipt) confirmSaved(receipt.result.id);
            else {
                setChecked(true);
                setFeedback('原單結果仍未確認。請核對原來輸入的顧客、商品、單價、件數及地址。');
            }
        } catch (error) {
            if (controller.signal.aborted) return;
            setFeedback(error instanceof OrderNotice ? error.message : '無法讀取原命令，請確認權限與連線。');
            await refreshPending();
        } finally {
            activeAttempt.current = null;
            sending.current = false;
            if (!controller.signal.aborted) setSaving(false);
        }
    }

    async function createOrder(e: React.FormEvent) {
        e.preventDefault();
        if (sending.current || !canSubmit) return;
        const product = products.find(row => row.id === orderForm.productId);
        if (!product) return;
        sending.current = true;
        const controller = new AbortController();
        activeAttempt.current = controller;
        setSaving(true);
        setFeedback('');
        let claimed = pending;
        try {
            const receipt = await submitOrder(actorId, {
                customerId: orderForm.customerId,
                ...(orderForm.shippingAddress.trim() && { shippingAddress: orderForm.shippingAddress.trim() }),
                items: [{
                    productId: product.id, quantity: Number(orderForm.quantity),
                    expectedUnitPrice: String(product.retailPrice),
                }],
            }, pending ?? undefined, intent => { claimed = intent; }, controller.signal);
            if (controller.signal.aborted) return;
            confirmSaved(receipt.result.id);
        } catch (error) {
            if (controller.signal.aborted) return;
            setFeedback(error instanceof OrderNotice ? error.message :
                '無法確認命令版本、連線或本機紀錄。請檢查原單，不會改用舊版提交。');
            setChecked(false);
            try {
                const pointer = await orderPointers.read(actorId);
                if (controller.signal.aborted) return;
                setPending(pointer);
                if (pointer || claimed) setShowCreate(false);
                if ((claimed || pointer) && !(claimed && pointer && samePointer(claimed, pointer))) {
                    setOrderForm(emptyOrderForm);
                    if (!(error instanceof OrderNotice && error.rejected)) {
                        setFeedback('原命令已由其他分頁處理或本機紀錄已變更。請先核對門市訂單。');
                        void queryClient.invalidateQueries({ queryKey: ['orders'] });
                    }
                }
            } catch {
                setStorage('unavailable');
                setShowCreate(false);
                if (claimed) setOrderForm(emptyOrderForm);
            }
        } finally {
            activeAttempt.current = null;
            sending.current = false;
            if (!controller.signal.aborted) setSaving(false);
        }
    }

    return (
        <div className="orders-page">
            <header className="page-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '32px', flexWrap: 'wrap', gap: '12px' }}>
                <div>
                    <h1 className="page-title">Sales Orders</h1>
                    <p className="page-subtitle" style={{ color: 'var(--text-muted)' }}>Track customer purchases and fulfillment status</p>
                </div>
                <div className="flex gap-12" style={{ flexWrap: 'wrap', minWidth: 0 }}>
                    <select
                        className="input-control"
                        style={{ width: '180px' }}
                        value={statusFilter}
                        disabled={saving}
                        onChange={(e) => { setDetailId(null); setStatusFilter(e.target.value); }}
                    >
                        <option value="">All Statuses</option>
                        <option value="pending">Pending</option>
                        <option value="completed">Completed</option>
                        <option value="cancelled">Cancelled</option>
                    </select>
                    <PlanGate plan="starter" fallback={null}>
                        <input
                            type="date"
                            className="input-control"
                            style={{ width: '150px' }}
                            value={exportFrom}
                            onChange={(e) => setExportFrom(e.target.value)}
                            title="Export from date"
                        />
                        <input
                            type="date"
                            className="input-control"
                            style={{ width: '150px' }}
                            value={exportTo}
                            onChange={(e) => setExportTo(e.target.value)}
                            title="Export to date"
                        />
                        <button
                            className="btn btn-ghost"
                            onClick={() => exportMutation.mutate()}
                            disabled={exportMutation.isPending || orderError || loading}
                        >
                            {exportMutation.isPending ? 'Exporting...' : 'Export Excel'}
                        </button>
                    </PlanGate>
                    {canCreate && <button className="btn btn-primary" onClick={openCreate} disabled={saving || !!pending || storage !== 'ready' || loading || orderError}>+ Create Order</button>}
                </div>
            </header>

            {confirmedId && <p role="status">已核對一般訂單 {confirmedId}，建立時尚未收款。</p>}
            {canInspect && storage === 'unavailable' && <section className="card" role="alert">
                無法確認本機原單紀錄。為避免重複出庫，目前暫停建立訂單。
                <button className="btn btn-ghost" type="button" disabled={saving} onClick={() => void refreshPending()}>重新讀取本機紀錄</button>
            </section>}
            {pending && !showCreate && (
                <section className="card" role="alert">
                    <p>建立結果未確認。請先查回原命令，避免重複出庫。</p>
                    <p>若售價已變更或找不到原商品，請保留命令並交由主管核對，避免另建新單。</p>
                    <p>原命令 <code style={{ overflowWrap: 'anywhere' }}>{pending.commandId}</code></p>
                    <button type="button" className="btn btn-ghost" disabled={saving} onClick={() => void checkOriginal()}>
                        {saving ? '核對中…' : '查回原命令'}
                    </button>
                    {checked && canCreate && <button type="button" className="btn btn-primary"
                        disabled={saving || orderError || storage !== 'ready'} onClick={() => { setFeedback(''); setShowCreate(true); }}>
                        核對原內容
                    </button>}
                </section>
            )}
            {!showCreate && feedback && <p role="alert">{feedback}</p>}

            <div className="card table-container">
                {orderError ? (
                    <div className="p-20" role="alert">
                        無法確認訂單清單。請核對權限及連線。
                        <button className="btn btn-ghost" onClick={() => void reloadOrders()}>重新查詢</button>
                    </div>
                ) : loading ? (
                    <div className="p-20 text-center shimmer" style={{ height: '300px' }}></div>
                ) : (
                    <table className="table">
                        <thead>
                            <tr>
                                <th>Order ID / Date</th>
                                <th>Customer</th>
                                <th>Items</th>
                                <th>Total Amount</th>
                                <th>Status</th>
                                <th style={{ textAlign: 'right' }}>Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            {orders.length === 0 ? (
                                <tr>
                                    <td colSpan={6} style={{ textAlign: 'center', padding: '40px', color: 'var(--text-muted)' }}>
                                        No orders found matching your criteria.
                                    </td>
                                </tr>
                            ) : (
                                orders.map((o) => (
                                    <Fragment key={o.id}>
                                        <tr>
                                            <td>
                                                <div style={{ fontFamily: 'JetBrains Mono', fontSize: '12px', color: 'var(--text-primary)', fontWeight: 600 }}>
                                                    #{o.id.slice(0, 8).toUpperCase()}
                                                </div>
                                                <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                                                    {new Date(o.createdAt).toLocaleString()}
                                                </div>
                                            </td>
                                            <td>
                                                <div style={{ fontWeight: 600 }}>{canReadContacts ? o.customer?.name || 'Walk-in' : '未顯示顧客資料'}</div>
                                                <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{canReadContacts && o.customer?.phone}</div>
                                            </td>
                                            <td>
                                                <span style={{ color: 'var(--text-muted)' }}>{o._count?.items || 0} items</span>
                                            </td>
                                            <td>
                                                <div style={{ fontWeight: 800, color: 'var(--text-primary)' }}>
                                                    ${String(o.totalAmount)}
                                                </div>
                                                <div style={{ fontSize: '11px', color: o.paymentStatus === 'paid' ? '#10b981' : '#f59e0b' }}>
                                                    {o.paymentStatus.toUpperCase()}
                                                </div>
                                            </td>
                                            <td>
                                                <span className={`badge ${getStatusBadgeClass(o.status)}`}>
                                                    {o.status}
                                                </span>
                                            </td>
                                            <td style={{ textAlign: 'right' }}>
                                                <button className="btn btn-ghost" style={{ padding: '6px 14px', fontSize: '13px' }}
                                                    type="button" aria-expanded={detailId === o.id}
                                                    onClick={() => setDetailId(detailId === o.id ? null : o.id)}>
                                                    {detailId === o.id ? '收合明細' : 'Details'}
                                                </button>
                                            </td>
                                        </tr>
                                        {detailId === o.id && <tr><td colSpan={6}>
                                            <OrderDetail id={o.id} scope={scope} permissions={permissions} />
                                        </td></tr>}
                                    </Fragment>
                                ))
                            )}
                        </tbody>
                    </table>
                )}
            </div>

            {showCreate && (
                <div className="modal-overlay" onClick={closeCreate}>
                    <div className="modal-content card" onClick={(e) => e.stopPropagation()}>
                        <h2 className="modal-title">{pending ? '核對原訂單' : 'Create Order'}</h2>
                        {pending && <p>只會重送相同命令。更改顧客、商品、單價、數量或地址都不會送出。</p>}
                        <form onSubmit={createOrder}>
                            {feedback && <p role="alert">{feedback}</p>}
                            {pickerError ? <div role="alert">
                                無法確認顧客或商品。請確認權限與連線。
                                {!orderError && <button type="button" className="btn btn-ghost" onClick={() => {
                                    void customersQuery.refetch();
                                    void productsQuery.refetch();
                                }}>重讀清單</button>}
                            </div> : pickerBusy ? <p role="status">讀取顧客及商品中…</p> : (
                            <fieldset disabled={saving} className="login-form">
                                <div className="input-group">
                                    <label className="input-label">Customer</label>
                                    <select className="input-field" required value={orderForm.customerId}
                                        onChange={(e) => setOrderForm({ ...orderForm, customerId: e.target.value })}>
                                        <option value="">Select customer</option>
                                        {customers.map((customer) => (
                                            <option key={customer.id} value={customer.id}>
                                                {customer.name || customer.phone || customer.id}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                                <div className="input-group">
                                    <label className="input-label">Product</label>
                                    <select className="input-field" required value={orderForm.productId}
                                        onChange={(e) => setOrderForm({ ...orderForm, productId: e.target.value })}>
                                        <option value="">Select product</option>
                                        {products.map((product) => (
                                            <option key={product.id} value={product.id}>
                                                {product.sku} - {product.name} · 單價 {String(product.retailPrice)} ({product.stockQuantity ?? '未確認'} 帳面量)
                                            </option>
                                        ))}
                                    </select>
                                </div>
                                <div className="input-group">
                                    <label className="input-label">Quantity</label>
                                    <input className="input-field" type="number" min="1" step="1" required value={orderForm.quantity}
                                        onChange={(e) => setOrderForm({ ...orderForm, quantity: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">Shipping Address</label>
                                    <input className="input-field" value={orderForm.shippingAddress}
                                        onChange={(e) => setOrderForm({ ...orderForm, shippingAddress: e.target.value })} />
                                </div>
                            </fieldset>)}
                            <p id="general-order-stock-effect" role="note">一般訂單建立後立即扣庫存，款項仍待收取。僅需預留商品時請勿送出。日後將訂單標為取消，不會自動回補庫存。</p>
                            <div className="modal-actions">
                                <button type="button" className="btn btn-ghost" disabled={saving} onClick={closeCreate}>Cancel</button>
                                <button type="submit" aria-describedby="general-order-stock-effect" className="btn btn-primary" disabled={saving || !canSubmit}>
                                    {saving ? '核對中…' : pending ? '確認相同內容並重送' : 'Create Order'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}

function OrderDetail({ id, scope, permissions }: { id: string; scope: string; permissions: readonly string[] }) {
    const { data, isError, refetch } = useGuardedRead({
        queryKey: ['orders', 'detail', scope, id],
        retry: false,
        gcTime: 0,
        queryFn: ({ signal }) => ordersApi.getOrderById(id, permissions, signal),
    });
    if (isError) return <div role="alert">無法確認原訂單明細。
        <button type="button" className="btn btn-ghost" onClick={() => void refetch()}>重新讀取明細</button>
    </div>;
    if (!data) return <span role="status">讀取訂單明細中…</span>;
    const order = data.data;
    return <section aria-label="原訂單明細">
        <h3>原訂單 {order.id}</h3>
        <p>付款狀態 {order.paymentStatus} · 原單合計 ${String(order.totalAmount)}</p>
        <ul>{order.items.map(item => <li key={item.id}>
            {item.product.sku} · {item.product.name} × {item.quantity} · 原單價 ${String(item.unitPrice)}
        </li>)}</ul>
    </section>;
}
