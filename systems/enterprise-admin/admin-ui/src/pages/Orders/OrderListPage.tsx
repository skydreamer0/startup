import { Fragment, useRef, useState } from 'react';
import { useGuardedRead } from '../../hooks/useGuardedRead';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ordersApi, Order } from '../../api/orders';
import { crmApi, Customer } from '../../api/crm';
import { inventoryApi, Product } from '../../api/inventory';
import { excelApi } from '../../api/excel';
import { useReaderSession } from '../../hooks/useReaderSession';
import PlanGate from '../../components/PlanGate';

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
    if (loading) return null;
    if (!user?.permissions.includes('read:orders')) return <p role="alert">無法讀取訂單，請確認權限。</p>;
    return <ScopedOrders key={scope} scope={scope} permissions={user.permissions} />;
}

function ScopedOrders({ scope, permissions }: { scope: string; permissions: readonly string[] }) {
    const canReadContacts = permissions.includes('read:crm');
    const canCreate = canReadContacts && permissions.includes('create:orders') && permissions.includes('read:products');
    const [statusFilter, setStatusFilter] = useState('');
    const [showCreate, setShowCreate] = useState(false);
    const [orderForm, setOrderForm] = useState<OrderForm>(emptyOrderForm);
    const [saving, setSaving] = useState(false);
    const sending = useRef(false);
    const [detailId, setDetailId] = useState<string | null>(null);
    const [review, setReview] = useState<'unverified' | 'refreshing' | 'failed' | 'ready' | null>(null);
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
    const canSubmit = canCreate && !pickerError && !pickerBusy && !review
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
        if (sending.current || review || orderError || !canCreate) return;
        setFeedback('');
        setOrderForm(emptyOrderForm);
        setShowCreate(true);
    }

    function closeCreate() {
        if (sending.current) return;
        setShowCreate(false);
        setOrderForm(emptyOrderForm);
    }

    async function checkList() {
        setReview('refreshing');
        const result = await reloadOrders();
        setReview(result.isSuccess ? 'ready' : 'failed');
    }

    async function createOrder(e: React.FormEvent) {
        e.preventDefault();
        if (sending.current || !canSubmit) return;
        sending.current = true;
        setSaving(true);
        setFeedback('');
        try {
            await ordersApi.createOrder({
                customerId: orderForm.customerId,
                shippingAddress: orderForm.shippingAddress.trim() || undefined,
                items: [{ productId: orderForm.productId, quantity: Number(orderForm.quantity) }],
            }, permissions);
            setShowCreate(false);
            setOrderForm(emptyOrderForm);
            void queryClient.invalidateQueries({ queryKey: ['orders'] });
            void queryClient.invalidateQueries({ queryKey: ['inventory', 'products'] });
        } catch (error) {
            const http = (error as { response?: { status?: number } })?.response?.status;
            if (http === 400 || http === 422) {
                setFeedback('訂單未受理，請核對商品、數量與可入帳金額。');
            } else if (http === 401 || http === 403) {
                setShowCreate(false);
                setOrderForm(emptyOrderForm);
                setFeedback('無法建立訂單，請重新確認帳號權限。');
                void queryClient.invalidateQueries({ queryKey: ['orders'] });
            } else {
                // No durable idempotency key on this legacy writer. An
                // interrupted POST never authorizes an automatic second sale.
                setShowCreate(false);
                setOrderForm(emptyOrderForm);
                setStatusFilter('');
                setDetailId(null);
                setReview('unverified');
            }
        } finally {
            sending.current = false;
            setSaving(false);
        }
    }

    return (
        <div className="orders-page">
            <header className="page-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '32px' }}>
                <div>
                    <h1 className="page-title">Sales Orders</h1>
                    <p className="page-subtitle" style={{ color: 'var(--text-muted)' }}>Track customer purchases and fulfillment status</p>
                </div>
                <div className="flex gap-12">
                    <select
                        className="input-control"
                        style={{ width: '180px' }}
                        value={statusFilter}
                        disabled={saving || !!review}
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
                    {canCreate && <button className="btn btn-primary" onClick={openCreate} disabled={saving || !!review || loading || orderError}>+ Create Order</button>}
                </div>
            </header>

            {review && (
                <section className="card" role="alert">
                    <p>建立結果未確認。請查閱原訂單明細及庫存流水，核對後再操作，避免重複出庫。</p>
                    <button className="btn btn-ghost" disabled={review === 'refreshing'} onClick={() => void checkList()}>
                        {review === 'refreshing' ? '核對清單中…' : '再查一次訂單'}
                    </button>
                    {review === 'failed' && <span>訂單重查未完成，請先確認連線或權限。</span>}
                    <button className="btn btn-primary" disabled={review !== 'ready' || orderError || loading || saving}
                        onClick={() => setReview(null)}>已人工核對，返回操作</button>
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
                        <h2 className="modal-title">Create Order</h2>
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
                                                {product.sku} - {product.name} ({product.stockQuantity ?? '未確認'} 帳面量)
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
                            <div className="modal-actions">
                                <button type="button" className="btn btn-ghost" disabled={saving} onClick={closeCreate}>Cancel</button>
                                <button type="submit" className="btn btn-primary" disabled={saving || !canSubmit}>
                                    {saving ? 'Creating...' : 'Create Order'}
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
