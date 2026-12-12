import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext, type AuthContextType } from '../../hooks/authContext';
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
