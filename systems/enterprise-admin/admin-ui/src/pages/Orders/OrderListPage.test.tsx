import { webcrypto } from 'node:crypto';
import { MemoryRouter } from 'react-router-dom';
import type { OrderPointer } from '../../lib/orderPointers';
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

const memory = new Map<string, OrderPointer>();
vi.mock('../../lib/orderPointers', async load => {
    const live = await load<typeof import('../../lib/orderPointers')>();
    return {
        ...live,
        orderPointers: {
            read: async (actor: string) => memory.get(actor) ?? null,
            reserve: async (pointer: OrderPointer) => {
                if (memory.has(pointer.scope.actorId)) throw new Error('concurrent');
                memory.set(pointer.scope.actorId, live.orderPointer.parse(pointer));
            },
            retry: async (pointer: OrderPointer) => {
                const saved = memory.get(pointer.scope.actorId);
                if (!saved || !live.samePointer(saved, pointer)) throw new Error('changed');
                memory.set(pointer.scope.actorId, { ...saved, replayStarted: true });
            },
            rejectFirst: async (pointer: OrderPointer) => {
                const saved = memory.get(pointer.scope.actorId);
                if (!saved || !live.samePointer(saved, pointer)) throw new Error('changed');
                if (saved.replayStarted) return saved;
                memory.delete(pointer.scope.actorId);
                return null;
            },
            finish: async (pointer: OrderPointer) => {
                const saved = memory.get(pointer.scope.actorId);
                if (!saved || !live.samePointer(saved, pointer)) throw new Error('changed');
                memory.delete(pointer.scope.actorId);
            },
        },
    };
});

const scope = { tenantId: 'tenant', storeId: 'primary', actorId: 'reader' };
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
        <MemoryRouter initialEntries={['/orders']}>
          <OrderListPage />
        </MemoryRouter>
    </AuthContext.Provider></QueryClientProvider>;
}

beforeEach(() => {
    vi.resetAllMocks();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal('crypto', webcrypto);
    memory.clear();
    get.mockImplementation(async (url: string) => {
        if (url.startsWith('/orders/v2/commands/')) return ok({
            commandId: url.split('/').pop(), status: 'UNKNOWN',
            payloadVersion: 2, resultVersion: 2, expectedRevision: 0, scope,
        });
        return ok(url === '/orders' ? [order] : detail);
    });
    people.mockResolvedValue({ data: [{ id: 'contact', name: 'QA-SELECT' }] });
    products.mockResolvedValue({ data: [{ id: 'A', sku: '00012', name: 'QA-ITEM', retailPrice: '10.0000' }] });
});
afterEach(() => { cleanup(); client.clear(); vi.unstubAllGlobals(); });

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

it('distinguishes an unpaid stock debit from a reservation before submission', async () => {
    render(renderAs(grants));
    await fillOrder();
    const note = screen.getByText('一般訂單建立後立即扣庫存，款項仍待收取。僅需預留商品時請勿送出。日後將訂單標為取消，不會自動回補庫存。');
    expect(note).toBeVisible();
    expect(screen.getByRole('button', { name: 'Create Order' })).toHaveAccessibleDescription(note.textContent!);
    expect(post).not.toHaveBeenCalled();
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

async function fillOrder() {
    await screen.findByText('QA-CONTACT');
    const open = screen.getByText('+ Create Order');
    await waitFor(() => expect(open).toBeEnabled());
    fireEvent.click(open);
    const contact = (await screen.findByText('QA-SELECT')).closest('select')!;
    const product = screen.getByText(/00012 - QA-ITEM/).closest('select')!;
    fireEvent.change(contact, { target: { value: 'contact' } });
    fireEvent.change(product, { target: { value: 'A' } });
    const form = product.closest('form')!;
    const address = form.querySelector('input:not([type])')!;
    fireEvent.change(address, { target: { value: 'PRIVATE-ADDRESS' } });
    return form;
}

function original(pointer: OrderPointer) {
    return ok({
        commandId: pointer.commandId, payloadHash: pointer.payloadHash, status: 'SUCCEEDED',
        payloadVersion: 2, resultVersion: 2, expectedRevision: 0, scope,
        result: { id: order.id, status: 'pending', paymentStatus: 'unpaid', totalAmount: '10', lineCount: 1 },
    });
}

it('checks the original after a lost reply, ignores a wrong amount and never posts twice on a double click', async () => {
    post.mockResolvedValueOnce({ status: 202, data: { success: true, data: {} } });
    const view = render(renderAs(grants));
    const form = await fillOrder();
    fireEvent.submit(form);
    fireEvent.submit(form);
    await screen.findByText('查回原命令');
    const pointer = memory.get('reader')!;
    expect(JSON.stringify(pointer)).not.toMatch(/PRIVATE-ADDRESS|contact|QA-ITEM|retailPrice/);
    expect(screen.getByText('+ Create Order')).toBeDisabled();
    view.unmount();
    render(renderAs(grants));
    await screen.findByText('查回原命令');
    await waitFor(() => expect(client.isFetching()).toBe(0));
    const mismatched = original(pointer);
    get.mockResolvedValueOnce(ok({ ...(mismatched.data.data as object),
        result: { id: order.id, status: 'pending', paymentStatus: 'unpaid', totalAmount: '11', lineCount: 1 } }));
    fireEvent.click(screen.getByText('查回原命令'));
    await screen.findByText(/不同內容的回條/);
    expect(memory.get('reader')).toEqual(pointer);
    get.mockResolvedValueOnce(original(pointer));
    fireEvent.click(screen.getByText('查回原命令'));
    await screen.findByText(/已核對一般訂單/);
    expect(memory.has('reader')).toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/orders/v2/commands',
        expect.objectContaining({ commandId: pointer.commandId, payload: expect.objectContaining({ customerId: 'contact' }) }),
        expect.objectContaining({ _retry: true }));
});

it('keeps the active draft, never falling back to an unkeyed write when the old server cannot query a command', async () => {
    render(renderAs(grants));
    const form = await fillOrder();
    get.mockRejectedValueOnce({ response: { status: 404 } });
    fireEvent.submit(form);
    await screen.findByText(/不會改用舊版/);
    expect(form).toBeInTheDocument();
    expect(screen.getByDisplayValue('PRIVATE-ADDRESS')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    expect(memory.size).toBe(0);
});

it('only retries the same command and exact payload after explicit reconciliation', async () => {
    render(renderAs(grants));
    const form = await fillOrder();
    post.mockRejectedValueOnce(new Error('lost'));
    fireEvent.submit(form);
    fireEvent.click(await screen.findByText('查回原命令'));
    fireEvent.click(await screen.findByText('核對原內容'));
    const quantity = await screen.findByRole('spinbutton');
    fireEvent.change(quantity, { target: { value: '2' } });
    fireEvent.submit(quantity.closest('form')!);
    await screen.findByText(/已變更，未重送/);
    expect(post).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('查回原命令'));
    fireEvent.click(await screen.findByText('核對原內容'));
    const same = await screen.findByRole('spinbutton');
    fireEvent.change(same, { target: { value: '1' } });
    post.mockResolvedValueOnce({ ...original(memory.get('reader')!), status: 201 });
    fireEvent.submit(same.closest('form')!);
    await screen.findByText(/已核對一般訂單/);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1]);
    expect(memory.size).toBe(0);
});

it.each(['finished', 'replaced'])('never turns a retry into a new order when another tab has %s the pointer', async state => {
    render(renderAs(grants));
    post.mockRejectedValueOnce(new Error('lost'));
    fireEvent.submit(await fillOrder());
    fireEvent.click(await screen.findByText('查回原命令'));
    fireEvent.click(await screen.findByText('核對原內容'));
    const form = (await screen.findByRole('spinbutton')).closest('form')!;
    await waitFor(() => expect(screen.getByText('確認相同內容並重送')).toBeEnabled());
    if (state === 'finished') memory.delete('reader');
    else memory.set('reader', { ...memory.get('reader')!, commandId: crypto.randomUUID() });
    fireEvent.submit(form);
    await screen.findByText(/請先核對門市訂單/);
    expect(form).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('PRIVATE-ADDRESS')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create Order' })).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
    if (state === 'replaced') expect(screen.getByText('+ Create Order')).toBeDisabled();
});

it('closes the original form if another tab finishes after commit and before the POST returns', async () => {
    render(renderAs(grants));
    post.mockImplementationOnce(async () => {
        const pointer = memory.get('reader')!;
        memory.delete('reader');
        return { ...original(pointer), status: 201 };
    });
    const form = await fillOrder();
    fireEvent.submit(form);
    await screen.findByText(/請先核對門市訂單/);
    expect(form).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('PRIVATE-ADDRESS')).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
});

it.each(['unmount', 'different grants'])('never posts after losing the editor during preflight (%s)', async kind => {
    const tree = render(renderAs(grants));
    const form = await fillOrder();
    let resume!: () => void;
    let signal!: AbortSignal;
    get.mockImplementationOnce((url: string, options: { signal: AbortSignal }) => new Promise(resolve => {
        signal = options.signal;
        resume = () => resolve(ok({ commandId: url.split('/').pop(), status: 'UNKNOWN',
            payloadVersion: 2, resultVersion: 2, expectedRevision: 0, scope }));
    }));
    fireEvent.submit(form);
    await waitFor(() => expect(resume).toBeDefined());
    if (kind === 'unmount') tree.unmount();
    else tree.rerender(renderAs(['read:orders', 'create:orders']));
    expect(signal.aborted).toBe(true);
    await act(async () => { resume(); });
    expect(post).not.toHaveBeenCalled();
    expect(memory.size).toBe(0);
});

it('keeps the command for lookup on remount after losing ownership during a posted request', async () => {
    const tree = render(renderAs(grants));
    let resume!: () => void;
    post.mockImplementationOnce(() => new Promise(resolve => {
        resume = () => resolve({ ...original(memory.get('reader')!), status: 201 });
    }));
    fireEvent.submit(await fillOrder());
    await waitFor(() => expect(resume).toBeDefined());
    tree.unmount();
    await act(async () => { resume(); });
    expect(memory.size).toBe(1);
    render(renderAs(grants));
    await screen.findByText('查回原命令');
    expect(post).toHaveBeenCalledTimes(1);
});

function rejection(status: number, code: string, extra: object = {}) {
    const state = status === 409 ? 'CONFLICT' : [401, 403].includes(status) ? 'DENIED' : 'VALIDATION';
    return { response: { status, data: { success: false, error: { code, message: 'fixture', command: {
        code: state, requestId: 'fixture', retryability: 'NONE', outcomeStatus: 'REJECTED',
    }, ...extra } } } };
}

it.each([
    rejection(400, 'COMMAND_UNKNOWN'),
    rejection(403, 'COMMAND_PAYLOAD_CONFLICT'),
    rejection(409, 'COMMAND_PAYLOAD_CONFLICT'),
    rejection(400, 'VALIDATION_FAILED', { details: [{ code: 'invalid_type', path: [], result: 'unexpected' }] }),
    { response: { ...rejection(403, 'FORBIDDEN').response, config: { method: 'post', url: '/orders' } } },
])('retains the original command on a contradictory or foreign failure, case %#', async error => {
    render(renderAs(grants));
    post.mockRejectedValueOnce(error);
    fireEvent.submit(await fillOrder());
    await screen.findByText('查回原命令');
    expect(memory.size).toBe(1);
    expect(screen.getByText('+ Create Order')).toBeDisabled();
});

it.each([
    rejection(400, 'VALIDATION_FAILED', { details: [{ code: 'invalid_type', path: ['payload', 'items', 0] }] }),
    rejection(403, 'FORBIDDEN'), rejection(409, 'ORDER_PRICE_CHANGED'), rejection(422, 'ORDER_AMOUNT_UNREPRESENTABLE'),
])('releases only a matching definitive first-send rejection, case %#', async error => {
    render(renderAs(grants));
    post.mockRejectedValueOnce(error);
    fireEvent.submit(await fillOrder());
    await screen.findByText(/此單未受理/);
    expect(memory.size).toBe(0);
    expect(post).toHaveBeenCalledTimes(1);
});

it('does not clear an uncertain replay in a second tab on the first response being rejected', async () => {
    render(renderAs(grants));
    post.mockImplementationOnce(async () => {
        memory.set('reader', { ...memory.get('reader')!, replayStarted: true });
        throw rejection(409, 'ORDER_PRICE_CHANGED');
    });
    fireEvent.submit(await fillOrder());
    await screen.findByText('查回原命令');
    expect(memory.get('reader')?.replayStarted).toBe(true);
    expect(screen.getByText('+ Create Order')).toBeDisabled();
});
