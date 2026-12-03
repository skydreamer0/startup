import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextType } from '../hooks/authContext';
import StoreDayPanel from '../pages/Shifts/StoreDayPanel';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../api/client', () => ({ default: { get, post } }));
const auth: AuthContextType = {
    user: { id: 'synthetic-reader', email: 'synthetic@example.test', fullName: 'Synthetic', roles: [], permissions: ['manage:shifts'] },
    loading: false, login: vi.fn(), demoLogin: vi.fn(), logout: vi.fn(), hasPermission: () => true,
};
let client: QueryClient;
afterEach(() => { cleanup(); client?.clear(); vi.resetAllMocks(); });

it('does not revive denied store-day records after a transient failure', async () => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let status = 200;
    get.mockImplementation(async () => {
        if (status !== 200) throw { response: { status } };
        return { data: { data: {
            version: 2, date: '2026-12-03', storeId: 'synthetic-store', paid: '60', refunded: '20', netCash: '40',
            unresolved: 0, fingerprint: 'synthetic-fingerprint', closedId: null, closedAt: null, changedAfterClose: false,
            total: 1, page: 1, pageSize: 20, events: [{ kind: 'PAYMENT', id: 'PRIVATE-PAYMENT', orderId: 'SYN-ORDER',
                orderNumber: null, method: 'CASH', amount: '60', occurredAt: '2026-12-03T02:00:00.000Z' }],
        } } };
    });
    render(<QueryClientProvider client={client}><AuthContext.Provider value={auth}><StoreDayPanel/></AuthContext.Provider></QueryClientProvider>);
    expect(await screen.findByText('PRIVATE-PAYMENT')).toBeVisible();
    status = 403;
    await act(async () => { await client.invalidateQueries({ queryKey: ['store-day'] }); });
    expect(screen.queryByText('PRIVATE-PAYMENT')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '確認逐筆日結' })).not.toBeInTheDocument();
    status = 500;
    await act(async () => { await client.invalidateQueries({ queryKey: ['store-day'] }); });
    expect(screen.queryByText('PRIVATE-PAYMENT')).not.toBeInTheDocument();
    status = 200;
    await act(async () => { await client.invalidateQueries({ queryKey: ['store-day'] }); });
    expect(await screen.findByText('PRIVATE-PAYMENT')).toBeVisible();
    expect(post).not.toHaveBeenCalled();
});
