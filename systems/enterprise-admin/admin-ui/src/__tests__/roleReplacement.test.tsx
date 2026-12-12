import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextType } from '../hooks/authContext';
import { advanceAuthGeneration } from '../api/authSession';
import RolesPage from '../pages/RolesPage';

const http = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('../api/client', () => ({ default: http }));
const roleId = '00000000-0000-4000-8000-000000000001';
const at = '2026-12-01T00:00:00.000Z';
const options = ['read', 'create', 'update'].map((action, index) => ({
    id: '00000000-0000-4000-8000-00000000001' + index, action, resource: 'products',
    description: null, createdAt: at, updatedAt: at,
}));
const [first, second, third] = options;
const role = (permissions = [first], isSystem = false) => ({
    id: roleId, name: 'Synthetic role', description: null, createdAt: at, isSystem, permissions,
});
const ok = (data: unknown, status = 200) => ({ status, data: { success: true, data } });
function deferred() {
    let resolve!: (value: unknown) => void;
    const promise = new Promise<unknown>(done => { resolve = done; });
    return { promise, resolve };
}
let client: QueryClient;
let list: () => Promise<unknown>;
function view(actor = 'reader', permissions = ['read:roles', 'update:roles']) {
    const auth: AuthContextType = {
        user: { id: actor, email: 'synthetic@example.invalid', fullName: actor, roles: [], permissions },
        loading: false, login: vi.fn(), logout: vi.fn(), demoLogin: vi.fn(),
        hasPermission: name => permissions.includes(name),
    };
    return <AuthContext.Provider value={auth}><QueryClientProvider client={client}>
        <RolesPage />
    </QueryClientProvider></AuthContext.Provider>;
}
const select = async () => fireEvent.click(await screen.findByRole('button', { name: /Synthetic role/ }));
const chip = (index: number) => screen.getByRole('button', { name: options[index].action + ':products' });
const putUrl = '/roles/' + roleId + '/permissions';
beforeEach(() => {
    vi.resetAllMocks();
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    list = async () => ok([role()]);
    http.get.mockImplementation(async (url: string) => {
        if (url === '/roles') return list();
        if (url === '/roles/permissions') return ok(options);
        throw new Error('Unexpected path');
    });
});
afterEach(() => { cleanup(); client.clear(); });

describe('role replacement reads the current set before another edit', () => {
    it('locks the entire matrix during the PUT and follow-up GET, then uses the fresh set', async () => {
        const write = deferred(), current = deferred();
        http.put.mockReturnValueOnce(write.promise);
        render(view());
        await select();
        expect(chip(0)).toHaveAttribute('aria-pressed', 'true');
        expect(chip(1)).toHaveAttribute('aria-pressed', 'false');
        const reread = vi.fn(() => current.promise);
        list = reread;
        fireEvent.click(chip(1));
        expect(chip(2)).toBeDisabled();
        fireEvent.click(chip(2));
        expect(http.put.mock.calls).toEqual([[putUrl, { permissionIds: [first.id, second.id] }, { _retry: true, timeout: 15000 }]]);
        await act(async () => { write.resolve(ok(role([second, first]))); });
        await waitFor(() => expect(reread).toHaveBeenCalledTimes(1));
        expect(chip(2)).toBeDisabled();
        fireEvent.click(chip(2));
        expect(http.put).toHaveBeenCalledTimes(1);
        await act(async () => { current.resolve(ok([role([second, first])])); });
        await waitFor(() => expect(chip(2)).toBeEnabled());
        expect(chip(1)).toHaveAttribute('aria-pressed', 'true');
        list = async () => ok([role(options)]);
        http.put.mockResolvedValueOnce(ok(role(options)));
        fireEvent.click(chip(2));
        await waitFor(() => expect(chip(2)).toHaveAttribute('aria-pressed', 'true'));
        expect(http.put).toHaveBeenLastCalledWith(putUrl, { permissionIds: [first.id, second.id, third.id] },
            { _retry: true, timeout: 15000 });
        expect(http.put).toHaveBeenCalledTimes(2);
    });

    it('keeps the prior intent after a malformed acknowledgement, denied read and failed retry', async () => {
        http.put.mockResolvedValueOnce(ok(role([third])));
        render(view());
        await select();
        fireEvent.click(chip(1));
        expect(await screen.findByRole('alert')).toHaveTextContent('無法確認權限異動');
        expect(chip(2)).toBeDisabled();
        list = async () => { throw { response: { status: 403 } }; };
        fireEvent.click(screen.getByRole('button', { name: '重新查詢權限' }));
        await screen.findByRole('button', { name: '重試角色權限' });
        expect(screen.queryByText('Synthetic role')).not.toBeInTheDocument();
        list = async () => { throw new Error('Offline'); };
        fireEvent.click(screen.getByRole('button', { name: '重試角色權限' }));
        await waitFor(() => expect(http.get.mock.calls.filter(([url]) => url === '/roles')).toHaveLength(3));
        await waitFor(() => expect(screen.getByRole('button', { name: '重試角色權限' })).toHaveAttribute('aria-busy', 'false'));
        expect(screen.queryByText('Synthetic role')).not.toBeInTheDocument();
        list = async () => ok([role([third])]);
        fireEvent.click(screen.getByRole('button', { name: '重試角色權限' }));
        const accept = await screen.findByRole('button', { name: /已核對，以目前權限繼續/ });
        expect(chip(0)).toBeDisabled();
        expect(chip(2)).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(accept);
        expect(chip(0)).toBeEnabled();
        expect(http.put).toHaveBeenCalledTimes(1);
    });

    it('requires a deliberate read after a 202 and never resends when the role disappears', async () => {
        http.put.mockResolvedValueOnce(ok(role([first, second]), 202));
        render(view());
        await select();
        fireEvent.click(chip(1));
        const read = await screen.findByRole('button', { name: '重新查詢權限' });
        expect(http.get.mock.calls.filter(([url]) => url === '/roles')).toHaveLength(1);
        list = async () => ok([]);
        fireEvent.click(read);
        expect(await screen.findByText(/已無此角色/)).toHaveAttribute('role', 'status');
        expect(screen.queryByText('Synthetic role')).not.toBeInTheDocument();
        expect(http.put).toHaveBeenCalledTimes(1);
    });

    it.each(['actor', 'generation', 'grant'])('ignores a late reply after a change of %s', async change => {
        const stale = deferred();
        http.put.mockReturnValueOnce(stale.promise);
        const page = render(view());
        await select();
        fireEvent.click(chip(1));
        list = async () => ok([role([third])]);
        if (change === 'generation') act(() => { advanceAuthGeneration(); });
        else page.rerender(change === 'actor' ? view('next') : view('reader', ['read:roles']));
        await select();
        expect(chip(2)).toHaveAttribute('aria-pressed', 'true');
        if (change === 'grant') expect(chip(0)).toBeDisabled();
        await act(async () => { stale.resolve(ok(role([first, second]))); });
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        expect(chip(1)).toHaveAttribute('aria-pressed', 'false');
        expect(http.get.mock.calls.filter(([url]) => url === '/roles')).toHaveLength(2);
        expect(http.put).toHaveBeenCalledTimes(1);
    });

    it('keeps system roles read-only and avoids a new read without role access', async () => {
        list = async () => ok([role([first], true)]);
        const page = render(view());
        await select();
        expect(chip(0)).toBeDisabled();
        page.rerender(view('reader', []));
        expect(screen.getByRole('alert')).toHaveTextContent('無法讀取角色');
        expect(screen.queryByText('Synthetic role')).not.toBeInTheDocument();
        expect(http.get).toHaveBeenCalledTimes(2);
        expect(http.put).not.toHaveBeenCalled();
    });

    it('does not construct a full replacement from contradictory role and permission rows', async () => {
        list = async () => ok([role([{ ...first, action: 'different' }])]);
        render(view());
        expect(await screen.findByRole('alert')).toHaveTextContent('讀取失敗');
        expect(screen.queryByText('Synthetic role')).not.toBeInTheDocument();
        expect(http.put).not.toHaveBeenCalled();
    });
});
