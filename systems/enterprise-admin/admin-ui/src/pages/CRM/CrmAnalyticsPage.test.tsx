import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext, type AuthContextType } from '../../hooks/authContext';
import { advanceAuthGeneration, currentAuthGeneration } from '../../api/authSession';
import CrmAnalyticsPage from './CrmAnalyticsPage';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../api/client', () => ({ default: { get } }));
const contact = { id: 'customer', name: 'SYNTHETIC-NAME', phone: 'QA-PHONE', lineUserId: 'EXTRA-PROFILE' };
const rfm = { summary: { vip: 0, loyal: 1, new: 0, dormant: 0, at_risk: 0 }, customers: [
    { ...contact, segment: 'loyal', recencyDays: 2, frequency: 3, monetary: 123, lastPurchaseDate: null },
] };
const churn = [{ ...contact, avgIntervalDays: 11, daysSinceLastPurchase: 30, riskLevel: 'high',
    estimatedChurnDate: null, purchaseCount: 3 }];
let client: QueryClient;
function renderAs(permissions: string[], id = 'reader') {
    const auth: AuthContextType = {
        user: { id, email: 'qa@example.invalid', fullName: 'Fixture', roles: [], permissions },
        loading: false, login: async () => {}, demoLogin: async () => {}, logout: () => {},
        hasPermission: permission => permissions.includes(permission),
    };
    return <QueryClientProvider client={client}><AuthContext.Provider value={auth}>
        <CrmAnalyticsPage />
    </AuthContext.Provider></QueryClientProvider>;
}
function legacy(url: string) {
    return { status: 200, data: { success: true, data: url === '/analytics/rfm' ? rfm : churn } };
}
function expectMasked() {
    expect(document.body).not.toHaveTextContent(contact.name);
    expect(document.body).not.toHaveTextContent(contact.phone);
    expect(document.querySelector('a[href], [data-phone]')).toBeNull();
}
beforeEach(() => {
    vi.resetAllMocks();
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    get.mockImplementation(async (url: string) => legacy(url));
});
afterEach(() => { cleanup(); client.clear(); });

it.each([false, true])('keeps analytics values on both tabs when read:crm is %s', async allowed => {
    render(renderAs(allowed ? ['read:analytics', 'read:crm'] : ['read:analytics']));
    expect(await screen.findByText('$123')).toBeVisible();
    for (const tab of ['rfm', 'churn']) {
        if (tab === 'churn') {
            fireEvent.click(screen.getByRole('button', { name: /Churn Risk/ }));
            expect(await screen.findByText('HIGH')).toBeVisible();
            expect(screen.getByText('11')).toBeVisible();
        }
        if (allowed) {
            expect(screen.getByText(contact.name)).toBeVisible();
            expect(screen.getByText(contact.phone)).toBeVisible();
        } else {
            expect(screen.getByText('未提供')).toBeVisible();
            expectMasked();
        }
    }
    const cached = JSON.stringify(client.getQueriesData({ queryKey: ['analytics'] }));
    expect(cached).not.toContain('EXTRA-PROFILE');
    if (!allowed) {
        expect(cached).not.toContain(contact.name);
        expect(cached).not.toContain(contact.phone);
    }
    expect(get.mock.calls.map(call => call[0]).sort()).toEqual(['/analytics/churn-risk', '/analytics/rfm']);
});

it('hides the old reader immediately on loss of CRM or analytics and ignores a late previous grant', async () => {
    const auth = ['read:analytics', 'read:crm'];
    const screenOwner = render(renderAs(auth));
    expect(await screen.findByText(contact.name)).toBeVisible();
    const pending: { signal: AbortSignal; resolve: () => void }[] = [];
    get.mockImplementation((url: string, { signal }: { signal: AbortSignal }) => new Promise(resolve => {
        pending.push({ signal, resolve: () => resolve(legacy(url)) });
    }));
    let late: Promise<void> | undefined;
    await act(async () => { late = client.refetchQueries({ queryKey: ['analytics'] }); });
    await waitFor(() => expect(pending).toHaveLength(2));
    get.mockImplementation(async (url: string) => legacy(url));
    screenOwner.rerender(renderAs(['read:analytics']));
    expectMasked();
    await waitFor(() => expect(pending.every(request => request.signal.aborted)).toBe(true));
    await act(async () => { pending.forEach(request => request.resolve()); await late; });
    expect(await screen.findByText('未提供')).toBeVisible();
    expect(screen.getByText('$123')).toBeVisible();
    expectMasked();
    const calls = get.mock.calls.length;
    screenOwner.rerender(renderAs(['read:crm'], 'other-reader'));
    expect(screen.getByRole('status')).toHaveTextContent('無法查看');
    expect(screen.queryByText('$123')).not.toBeInTheDocument();
    expectMasked();
    expect(get).toHaveBeenCalledTimes(calls);
});

it.each(['rfm', 'churn-risk'])('retains a %s denial across both tabs, failed retry and cache replacement', async endpoint => {
    const auth = ['read:analytics', 'read:crm'];
    const owner = render(renderAs(auth));
    expect(await screen.findByText(contact.name)).toBeVisible();
    if (endpoint === 'rfm') {
        fireEvent.click(screen.getByRole('button', { name: /Churn Risk/ }));
        expect(await screen.findByText('HIGH')).toBeVisible();
    }
    const key = ['analytics', endpoint, {
        scope: JSON.stringify(['reader', currentAuthGeneration(), auth]), contacts: true,
    }, { readerId: 'reader' }];
    const cached = client.getQueryCache().find({ queryKey: key, exact: true });
    await waitFor(() => expect(cached?.state.status).toBe('success'));
    const authorized = cached!.state.data;
    expect(JSON.stringify(authorized)).toContain(contact.name);
    expect(JSON.stringify(authorized)).toContain(contact.phone);
    get.mockRejectedValueOnce({ response: { status: 403 } });
    await act(async () => { await client.refetchQueries({ queryKey: key, exact: true }); });
    expect(await screen.findByRole('alert')).toHaveTextContent('顧客分析存取被拒絕');
    expectMasked();
    expect(screen.queryByText(/No Customers|No customers with/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Churn Risk/ })).not.toBeInTheDocument();
    const retry = () => screen.getByRole('button', { name: '重試顧客分析' });
    get.mockImplementation(async (url: string) => {
        if (url === '/analytics/' + endpoint) throw { response: { status: 503 } };
        return legacy(url);
    });
    fireEvent.click(retry());
    await waitFor(() => expect(get).toHaveBeenCalledTimes(5));
    await waitFor(() => expect(retry()).toHaveAttribute('aria-busy', 'false'));
    expect(screen.getByRole('alert')).toHaveTextContent('存取被拒絕');
    expectMasked();
    act(() => { client.setQueryData(key, authorized); });
    expect(client.getQueryState(key)?.status).toBe('success');
    owner.rerender(renderAs(auth));
    expect(screen.getByRole('alert')).toHaveTextContent('存取被拒絕');
    expectMasked();
    get.mockImplementation(async (url: string) => legacy(url));
    fireEvent.click(retry());
    expect(await screen.findByText(contact.name)).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(get).toHaveBeenCalledTimes(7);
});

it('requires a new successful read after login renewal and remount, even with an unchanged user ID', async () => {
    const auth = ['read:analytics', 'read:crm'];
    const owner = render(renderAs(auth));
    await screen.findByText(contact.name);
    get.mockRejectedValue({ response: { status: 403 } });
    await act(async () => { await client.refetchQueries({ queryKey: ['analytics'] }); });
    expect(await screen.findByRole('alert')).toHaveTextContent('存取被拒絕');
    owner.unmount();
    get.mockRejectedValue({ response: { status: 503 } });
    render(renderAs(auth));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(6));
    expectMasked();
    get.mockImplementation(async (url: string) => {
        const newContact = { name: 'Current visitor', phone: 'New contact' };
        const data = url === '/analytics/rfm'
            ? { ...rfm, customers: rfm.customers.map(row => ({ ...row, ...newContact })) }
            : churn.map(row => ({ ...row, ...newContact }));
        return { status: 200, data: { success: true, data } };
    });
    act(() => { advanceAuthGeneration(); });
    expect(await screen.findByText('Current visitor')).toBeVisible();
    expect(screen.getByText('New contact')).toBeVisible();
    expectMasked();
    expect(get).toHaveBeenCalledTimes(8);
});
