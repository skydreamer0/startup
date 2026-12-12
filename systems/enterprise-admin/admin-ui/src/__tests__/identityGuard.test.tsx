import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextType } from '../hooks/authContext';
import AuditLogsPage from '../pages/AuditLogsPage';
import RolesPage from '../pages/RolesPage';
import UsersPage from '../pages/UsersPage';

const get = vi.hoisted(() => vi.fn());
vi.mock('../api/client', () => ({ default: { get } }));
const createdAt = '2026-12-01T00:00:00.000Z';
const meta = { page: 1, limit: 20, total: 1 };
const views = [
    { key: 'users', path: '/users', Page: UsersPage },
    { key: 'roles', path: '/roles', Page: RolesPage },
    { key: 'audit-logs', path: '/audit-logs', Page: AuditLogsPage },
];
function reader(id: string): AuthContextType {
    return { user: { id, email: 'synthetic@example.test', fullName: id, roles: [], permissions: [] },
        loading: false, login: vi.fn(), logout: vi.fn(), demoLogin: vi.fn(), hasPermission: () => true };
}
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('identity read ownership', () => {
    for (const { key, path, Page } of views) {
        it(key + ' hides prior principal data after denial, failed retry, and handover', async () => {
            const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
            let name = 'Private Reader A';
            let status = 200;
            get.mockImplementation(async (url: string) => {
                if (url !== path) return { status: 200, data: { success: true, data: [] } };
                if (status !== 200) throw { response: { status } };
                const user = { id: 'synthetic', fullName: name, email: 'fixture@example.test' };
                if (path === '/users') return { status: 200, data: { success: true, meta, data: [
                    { ...user, status: 'active', roles: [], createdAt, lastLoginAt: null },
                ] } };
                if (path === '/roles') return { status: 200, data: { success: true, data: [
                    { id: 'synthetic', name, description: null, isSystem: false, permissions: [], createdAt },
                ] } };
                return { status: 200, data: { success: true, meta, data: [
                    { id: 'synthetic', action: 'LOGIN', user, resourceType: 'users', resourceId: user.id, ipAddress: null, createdAt },
                ] } };
            });
            const view = (id: string) => <AuthContext.Provider value={reader(id)}>
                <QueryClientProvider client={client}><Page /></QueryClientProvider>
            </AuthContext.Provider>;
            const page = render(view('A'));
            expect(await screen.findByText(name)).toBeVisible();
            if (key === 'users') {
                fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
                expect(screen.getByDisplayValue(name)).toBeVisible();
            }
            for (const nextStatus of [403, 500]) {
                status = nextStatus;
                await act(async () => { await client.invalidateQueries({ queryKey: [key] }); });
                expect(await screen.findByRole('alert')).toHaveTextContent('存取被拒絕');
                expect(screen.queryByText(name)).not.toBeInTheDocument();
                expect(screen.queryByDisplayValue(name)).not.toBeInTheDocument();
            }
            status = 200;
            name = 'Reauthorized Reader A';
            await act(async () => { await client.invalidateQueries({ queryKey: [key] }); });
            expect(await screen.findByText(name)).toBeVisible();
            expect(screen.queryByDisplayValue('Private Reader A')).not.toBeInTheDocument();
            name = 'Private Reader B';
            page.rerender(view('B'));
            expect(screen.queryByText('Reauthorized Reader A')).not.toBeInTheDocument();
            expect(await screen.findByText(name)).toBeVisible();
            await waitFor(() => expect(get.mock.calls.some(([target, options]) =>
                target === path && options?.signal instanceof AbortSignal)).toBe(true));
            page.unmount();
            client.clear();
        });
    }
});
