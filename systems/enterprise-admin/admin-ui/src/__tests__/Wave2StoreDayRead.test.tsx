import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextType } from '../hooks/authContext';
import StoreDayPanel from '../pages/Shifts/StoreDayPanel';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../api/client', () => ({ default: { get, post } }));
const auth: AuthContextType = {
    user: { id: 'synthetic-reader', email: 'synthetic@example.test', fullName: 'Synthetic', roles: [], permissions: ['read:shifts', 'manage:shifts'] },
    loading: false, login: vi.fn(), demoLogin: vi.fn(), logout: vi.fn(), hasPermission: () => true,
};
let client: QueryClient;
afterEach(() => { cleanup(); client?.clear(); vi.resetAllMocks(); });

it.each([401, 403])('evicts store-day records after %s through retry and remount until a fresh authorized read', async deniedStatus => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let status = 200;
    let marker = 'PRIVATE-PAYMENT';
    get.mockImplementation(async (path: string) => {
        if (status !== 200) throw { response: { status } };
        return { status: 200, data: { success: true, data: {
            version: 2, date: path.split('/').pop(), storeId: 'synthetic-store', paid: '60', refunded: '20', netCash: '40',
            unresolved: 0, fingerprint: 'a'.repeat(64), closedId: null, closedAt: null, changedAfterClose: false,
            total: 1, page: 1, pageSize: 20, events: [{ kind: 'PAYMENT', id: marker, orderId: 'SYN-ORDER',
                orderNumber: null, method: 'CASH', amount: '60', occurredAt: '2026-12-03T02:00:00.000Z' }],
        } } };
    });
    const mount = () => render(<QueryClientProvider client={client}><AuthContext.Provider value={auth}><StoreDayPanel/></AuthContext.Provider></QueryClientProvider>);
    const view = mount();
    expect(await screen.findByText('PRIVATE-PAYMENT')).toBeVisible();
    const previous = client.getQueryCache().find({ queryKey: ['store-day'], exact: false })!;
    const sibling = [...previous.queryKey.slice(0, -1), 2];
    client.setQueryData(sibling, previous.state.data);
    const otherReader = ['store-day', 'different-reader', previous.queryKey[2], 1];
    client.setQueryData(otherReader, 'OTHER-READER');
    let finishOtherPage!: () => void;
    const stalePage = previous.state.data;
    const pendingPage = client.fetchQuery({queryKey: sibling, queryFn: ({signal}) =>
      new Promise(resolve => { expect(signal.aborted).toBe(false); finishOtherPage = () => resolve(stalePage); }),
    }).catch(() => undefined);
    status = deniedStatus;
    await act(async () => { await client.invalidateQueries({ queryKey: previous.queryKey, exact: true }); });
    // Fetch completion and the observer's committed DOM are distinct events.
    await screen.findByText(/存取被拒絕/);
    expect(screen.queryByText('PRIVATE-PAYMENT')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '確認逐筆日結' })).not.toBeInTheDocument();
    await act(async () => { finishOtherPage(); await pendingPage; });
    expect(client.getQueryData(otherReader)).toBe('OTHER-READER');
    expect(client.getQueryData(previous.queryKey)).toBeNull();
    expect(client.getQueryData(sibling)).toBeNull();
    status = 500;
    fireEvent.click(screen.getByRole('button', { name: '重試日結明細' }));
    await waitFor(() => expect(previous.state.error).toMatchObject({ response: { status: 500 } }));
    expect(screen.queryByText('PRIVATE-PAYMENT')).not.toBeInTheDocument();
    view.unmount();
    let release!: () => void;
    get.mockImplementationOnce(() => new Promise((_, reject) => { release = () => reject({response: {status: 500}}); }));
    mount();
    await waitFor(() => expect(screen.getByRole('button', { name: '重試日結明細' })).toHaveAttribute('aria-busy', 'true'));
    expect(screen.queryByText('PRIVATE-PAYMENT')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '確認逐筆日結' })).not.toBeInTheDocument();
    await act(async () => { release(); });
    await waitFor(() => expect(screen.getByRole('button', { name: '重試日結明細' })).toHaveAttribute('aria-busy', 'false'));
    expect(screen.getByText(/存取被拒絕/)).toBeVisible();
    status = 200;
    // Neither an HTTP 200 failure envelope nor a different page reauthorizes the cache.
    for (const invalid of [
      { status: 200, data: { success: false, data: stalePage } },
      { status: 200, data: { success: true, data: { ...(stalePage as object), page: 99 } } },
      { status: 200, data: { success: true, data: { ...(stalePage as object), version: 1 } } },
      { status: 200, data: { success: true, data: { ...(stalePage as object), fingerprint: 'not-a-fingerprint' } } },
      { status: 200, data: { success: true, data: { ...(stalePage as object), unresolved: 1 } } },
    ]) {
      const previousFailures = previous.state.errorUpdateCount;
      get.mockResolvedValueOnce(invalid);
      fireEvent.click(screen.getByRole('button', { name: '重試日結明細' }));
      await waitFor(() => expect(previous.state.errorUpdateCount).toBeGreaterThan(previousFailures));
      expect(previous.state.error).toHaveProperty('message', '日結回應與查詢不符');
      expect(client.getQueryData(previous.queryKey)).toBeNull();
      expect(screen.queryByText('PRIVATE-PAYMENT')).not.toBeInTheDocument();
    }
    marker = 'NEW-AUTHORIZED-PAYMENT';
    fireEvent.click(screen.getByRole('button', { name: '重試日結明細' }));
    expect(await screen.findByText('NEW-AUTHORIZED-PAYMENT')).toBeVisible();
    expect(screen.queryByText('PRIVATE-PAYMENT')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '確認逐筆日結' })).toBeEnabled();
    expect(client.getQueryData(sibling)).toBeNull();
    expect(post).not.toHaveBeenCalled();
});

it('distinguishes refund and unknown methods without changing server money or close payload', async () => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    get.mockImplementation(async (path: string) => ({ status: 200, data: { success: true, data: {
        version: 2, date: path.split('/').pop(), storeId: 'synthetic-store', paid: '60.00', refunded: '20.00',
        netCash: null, unresolved: 1, fingerprint: 'a'.repeat(64),
        closedId: null, closedAt: null, changedAfterClose: false, total: 4, page: 1, pageSize: 20,
        events: [
            { kind: 'PAYMENT', id: 'synthetic-a', orderId: 'one', orderNumber: 'SYN-ONE', method: 'CASH', amount: '60.00', occurredAt: '2026-12-03T02:00:00.000Z' },
            { kind: 'REFUND', id: 'synthetic-b', orderId: 'one', orderNumber: 'SYN-ONE', method: 'CARD', amount: '20.00', occurredAt: '2026-12-03T03:00:00.000Z' },
            { kind: 'UNRECONCILED_ORDER', id: 'synthetic-c', orderId: 'two', orderNumber: null, method: null, amount: null, occurredAt: '2026-12-03T04:00:00.000Z' },
            { kind: 'PAYMENT', id: 'synthetic-d', orderId: 'three', orderNumber: null, method: 'FUTURE_METHOD', amount: '0.00', occurredAt: '2026-12-03T05:00:00.000Z' },
        ],
    } } }));
    render(<QueryClientProvider client={client}><AuthContext.Provider value={auth}><StoreDayPanel/></AuthContext.Provider></QueryClientProvider>);
    expect(await screen.findByText('現金')).toBeVisible();
    expect(screen.getByText('卡片')).toBeVisible();
    expect(screen.getByText('未確認')).toBeVisible();
    expect(screen.getByText('未識別（FUTURE_METHOD）')).toBeVisible();
    expect(screen.getByText('60.00 元')).toBeVisible();
    expect(screen.getByText('20.00 元')).toBeVisible();
    expect(screen.getAllByText('待核對').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText('40.00 元')).not.toBeInTheDocument();
    expect(screen.getByRole('button', {name: '確認逐筆日結'})).toBeDisabled();
    expect(post).not.toHaveBeenCalled();
});
