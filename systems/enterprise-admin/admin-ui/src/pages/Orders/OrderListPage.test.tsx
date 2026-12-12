import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext, type AuthContextType } from '../../hooks/authContext';
import OrderListPage from './OrderListPage';
import { advanceAuthGeneration } from '../../api/authSession';

const { get, post, people, products } = vi.hoisted(() => ({
    get: vi.fn(), post: vi.fn(), people: vi.fn(), products: vi.fn(),
}));
vi.mock('../../api/client', () => ({ default: { get, post } }));
vi.mock('../../api/crm', () => ({ crmApi: { getCustomers: people } }));
vi.mock('../../api/inventory', () => ({ inventoryApi: { getProducts: products } }));
vi.mock('../../components/PlanGate', () => ({ default: () => null }));

const grants = ['read:orders', 'create:orders', 'read:products', 'read:crm'];
const order = {
    id: 'original-order', status: 'pending', paymentStatus: 'unpaid', paymentMethod: 'cash',
    orderNumber: null, discountAmount: '0', totalAmount: '12.3456', createdAt: '2026-10-01T20:00:00Z',
    customerId: 'contact', customer: { id: 'contact', name: 'QA-CONTACT', phone: 'QA-NUMBER' },
    shippingAddress: 'NOT-IN-LIST', _count: { items: 1 },
};
const detail = { ...order, items: [{
    id: 'line', productId: 'A', quantity: 1, unitPrice: order.totalAmount, finalUnitPrice: null,
    product: { id: 'A', sku: '00012', name: 'QA-ITEM', cost: 'PRIVATE-COST' },
}] };
const ok = (data: unknown) => ({ status: 200, data: { success: true, data } });
let client: QueryClient;
function renderAs(permissions: string[], id = 'reader') {
    const auth: AuthContextType = {
        user: { id, email: 'qa@example.invalid', fullName: 'Fixture', roles: [], permissions },
        loading: false, login: async () => {}, demoLogin: async () => {}, logout: () => {},
        hasPermission: permission => permissions.includes(permission),
    };
    return <QueryClientProvider client={client}><AuthContext.Provider value={auth}>
        <OrderListPage />
    </AuthContext.Provider></QueryClientProvider>;
}

beforeEach(() => {
    vi.resetAllMocks();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    get.mockImplementation((url: string) => Promise.resolve(ok(url === '/orders' ? [order] : detail)));
    people.mockResolvedValue({ data: [{ id: 'contact', name: 'QA-SELECT' }] });
    products.mockResolvedValue({ data: [{ id: 'A', sku: '00012', name: 'QA-ITEM' }] });
});
afterEach(() => { cleanup(); client.clear(); });

it('uses the original order ID and keeps exact amounts, no contact or cost for order-only readers', async () => {
    render(renderAs(['read:orders']));
    fireEvent.click(await screen.findByRole('button', { name: 'Details' }));
    const panel = await screen.findByRole('region', { name: '原訂單明細' });
    expect(panel).toHaveTextContent('original-order');
    expect(panel).toHaveTextContent('12.3456');
    expect(panel).toHaveTextContent('00012');
    expect(get).toHaveBeenCalledWith('/orders/original-order', expect.objectContaining({ signal: expect.anything() }));
    expect(document.body).not.toHaveTextContent(/QA-CONTACT|QA-NUMBER|NOT-IN-LIST|PRIVATE-COST/);
    expect(screen.queryByText('+ Create Order')).toBeNull();
    expect(people).not.toHaveBeenCalled();
});

it('clears a denied detail on refetch and rejects a reply for another order', async () => {
    render(renderAs(grants));
    fireEvent.click(await screen.findByText('Details'));
    await screen.findByText(/QA-ITEM/);
    get.mockRejectedValueOnce({ response: { status: 403 } });
    await act(async () => { await client.invalidateQueries({ queryKey: ['orders','detail'] }); });
    const retry = await screen.findByText('重新讀取明細');
    expect(document.body).not.toHaveTextContent('QA-ITEM');
    get.mockResolvedValueOnce(ok({ ...detail, id: 'another-order' }));
    fireEvent.click(retry);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(document.body).not.toHaveTextContent(/QA-ITEM|another-order/);
    expect(screen.getByText('重新讀取明細')).toBeInTheDocument();
});

it('aborts the previous reader, ignores a late response and hides the editor on a session change', async () => {
    const tree = render(renderAs(grants));
    await screen.findByText('QA-CONTACT');
    fireEvent.click(screen.getByText('+ Create Order'));
    await screen.findByText('QA-SELECT');
    let finish!: (payload: unknown) => void;
    get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    act(() => { advanceAuthGeneration(); });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    const signal = get.mock.calls[1][1].signal as AbortSignal;
    expect(screen.queryByText('QA-SELECT')).toBeNull();
    tree.rerender(renderAs([], 'other'));
    expect(signal.aborted).toBe(true);
    await act(async () => { finish(ok([order])); });
    expect(screen.getByRole('alert')).toHaveTextContent('無法讀取訂單');
    expect(document.body).not.toHaveTextContent(/QA-CONTACT|QA-NUMBER/);
});

it('does not treat a failed picker as empty or allow a create', async () => {
    products.mockRejectedValueOnce({ response: { status: 403 } });
    render(renderAs(grants));
    await screen.findByText('QA-CONTACT');
    fireEvent.click(screen.getByText('+ Create Order'));
    await screen.findByText('重讀清單');
    expect(screen.getByRole('button', { name: 'Create Order' })).toBeDisabled();
    expect(screen.queryByText('QA-SELECT')).toBeNull();
    expect(post).not.toHaveBeenCalled();
});

it('keeps an unconfirmed write single-shot until list refresh and explicit human reconciliation', async () => {
    post.mockResolvedValueOnce({ status: 202, data: { success: true, data: {} } });
    render(renderAs(grants));
    await screen.findByText('QA-CONTACT');
    fireEvent.click(screen.getByText('+ Create Order'));
    const contact = (await screen.findByText('QA-SELECT')).closest('select')!;
    const product = screen.getByText(/00012 - QA-ITEM/).closest('select')!;
    fireEvent.change(contact, { target: { value: 'contact' } });
    fireEvent.change(product, { target: { value: 'A' } });
    const form = product.closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await screen.findByText(/建立結果未確認/);
    const acknowledge = screen.getByText('已人工核對，返回操作');
    expect(acknowledge).toBeDisabled();
    expect(screen.getByText('+ Create Order')).toBeDisabled();
    get.mockRejectedValueOnce({ response: { status: 403 } });
    fireEvent.click(screen.getByText('再查一次訂單'));
    await screen.findByText(/訂單重查未完成/);
    expect(acknowledge).toBeDisabled();
    expect(screen.queryByText('QA-CONTACT')).toBeNull();
    fireEvent.click(screen.getByText('再查一次訂單'));
    await waitFor(() => expect(acknowledge).toBeEnabled());
    fireEvent.click(acknowledge);
    expect(screen.getByText('+ Create Order')).toBeEnabled();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/orders', expect.objectContaining({ customerId: 'contact' }),
        expect.objectContaining({ _retry: true }));
});
