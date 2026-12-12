import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { advanceAuthGeneration } from '../../api/authSession';
import ReservationPage from './ReservationPage';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../api/client', () => ({ default: { get, post } }));
const actorId = crypto.randomUUID(), tenantId = crypto.randomUUID(), storeId = crypto.randomUUID();
const permissions = new Set<string>();
vi.mock('../../hooks/authContext', () => ({ useAuth: () => ({
    user: { id: actorId }, loading: false, hasPermission: (key: string) => permissions.has(key),
}) }));
const scope = { tenantId, storeId, actorId };
const row = { unitPrice: '10.0000', stockEligible: true, name: '受控顧客預訂', sku: 'TEST-11', reservationId: crypto.randomUUID(), customerId: crypto.randomUUID(),
    stockLocationId: crypto.randomUUID(), batchId: crypto.randomUUID(), productId: crypto.randomUUID(), locationCode: 'A3',
    batchNumber: 'SYNTHETIC', batchExpiryDate: '2099-01-01T00:00:00.000Z', stockUnitLabel: '顆',
    quantity: 7, remaining: 3, delivered: 4, due: false, revision: 102, expiresAt: '2098-04-01T00:00:00.000Z' };
const ok = (data: unknown) => ({ data: { success: true, data } });
const queue = { scope, availabilityVersion: 2, observedAt: '2097-10-01T00:00:00.000Z',
    filter: { productId: null, state: 'open', after: null }, items: [{ ...row, remaining: 3, delivered: 4 }], policy: { canCreate: true, canUpdate: true, canFulfill: false }, after: null };
const renderPage = () => render(<QueryClientProvider client={new QueryClient()}><ReservationPage /></QueryClientProvider>);
beforeEach(() => {
    vi.resetAllMocks();
    sessionStorage.clear();
    permissions.clear();
    for (const grant of ['read:orders', 'read:products', 'create:orders', 'update:orders']) permissions.add(grant);
});
afterEach(() => { cleanup(); sessionStorage.clear(); });

it('requires both local reads and keeps CRM separate from order creation', async () => {
    permissions.delete('read:products');
    const view = renderPage();
    expect(screen.getByRole('alert')).toHaveTextContent('需要查閱');
    expect(get).not.toHaveBeenCalled();
    view.unmount();
    permissions.add('read:products');
    get.mockResolvedValueOnce(ok(queue));
    renderPage();
    expect(await screen.findByText(row.name)).toBeVisible();
    expect(screen.queryByRole('button', { name: '新增保留' })).not.toBeInTheDocument();
    expect(get).toHaveBeenCalledTimes(1);
});
it('cancels the previous generation, ignores late success and hides a scope change even for the same actor', async () => {
    let release: (result: unknown) => void = () => {};
    get.mockReturnValueOnce(new Promise(resolve => { release = resolve; }))
        .mockResolvedValueOnce(ok({ ...queue, items: [] }))
        .mockResolvedValueOnce(ok({ ...queue, scope: { ...scope, storeId: crypto.randomUUID() } }));
    renderPage();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    const first = get.mock.calls[0][1].signal;
    act(() => { advanceAuthGeneration(); });
    expect(await screen.findByText(/本頁沒有符合/)).toBeVisible();
    expect(first.aborted).toBe(true);
    await act(async () => { release(ok(queue)); });
    expect(screen.queryByText(row.name)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新整理' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('已隱藏資料');
    expect(screen.queryByText(row.name)).not.toBeInTheDocument();
});
it('fails closed on an invalid local envelope or storage identity handover', async () => {
    permissions.add('read:crm');
    sessionStorage.setItem('admin.reservation.v2:' + [tenantId, storeId, actorId].join(':'), '{}');
    get.mockResolvedValueOnce(ok(queue));
    renderPage();
    expect(await screen.findByText(row.name)).toBeVisible();
    expect(screen.getByRole('button', { name: '新增保留' })).toBeDisabled();
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken', storageArea: localStorage })); });
    expect(screen.getByRole('alert')).toHaveTextContent('已隱藏資料');
    expect(screen.queryByText(row.name)).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
});
it('finds ACK in a newer history page before offering any older order for signature', async () => {
    const orderId = crypto.randomUUID();
    const history = Array.from({ length: 102 }, (_, index) => {
        const revision = 102 - index;
        const action = revision === 102 ? 'ACK' : revision === 2 ? 'FULFILL' : revision === 1 ? 'RESERVE' : 'RENEW';
        return { ...scope, reservationId: row.reservationId, revision, action, occurredAt: '2097-10-01T00:00:00.000Z',
            expiresAt: new Date(Date.parse(row.expiresAt) - Math.max(0, 101 - Math.max(2, revision)) * 60000).toISOString(),
            delivered: revision === 1 ? 0 : 4, remaining: revision === 1 ? 7 : 3, units: revision === 1 ? 7 : revision === 2 ? 4 : 0,
            orderId: action === 'ACK' || action === 'FULFILL' ? orderId : null };
    });
    const line = { ...scope, ...row, id: row.reservationId, disposition: 'RELEASED' };
    get.mockResolvedValueOnce(ok({ ...queue, items: [] })).mockResolvedValueOnce(ok({ ...queue, filter: { ...queue.filter, state: 'all' }, items: [row] }))
        .mockResolvedValueOnce(ok({ line, history: history.slice(0, 100), hasEarlier: true, beforeRevision: 3 }))
        .mockResolvedValueOnce(ok({ line, history: history.slice(100), hasEarlier: false, beforeRevision: null }));
    renderPage();
    await screen.findByText(/本頁沒有符合/);
    fireEvent.change(screen.getByLabelText('顯示範圍'), { target: { value: 'all' } });
    fireEvent.click(await screen.findByRole('button', { name: /明細/ }));
    fireEvent.click(await screen.findByRole('button', { name: '載入較早紀錄' }));
    expect(await screen.findByText('已收訖')).toBeVisible();
    expect(get.mock.calls[3][1].params.beforeRevision).toBe(3);
    expect(screen.queryByRole('button', { name: /辦理收訖/ })).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
});

it('shows the original hold for audit and release after archival but removes the renewal action', async () => {
    const held = { ...row, remaining: 7, delivered: 0, revision: 1, stockEligible: false };
    const history = [{ ...scope, ...held, action: 'RESERVE', units: 7, occurredAt: queue.observedAt, orderId: null }];
    get.mockResolvedValueOnce(ok({ ...queue, items: [held] })).mockResolvedValueOnce(ok({
        line: { ...scope, ...held, id: held.reservationId, disposition: 'RELEASED' }, history, hasEarlier: false, beforeRevision: null,
    }));
    renderPage();
    expect(await screen.findByText(/暫停交付/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /明細/ }));
    expect(await screen.findByRole('option', { name: '釋放數量' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '取消餘量' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: '延長期限' })).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
});
