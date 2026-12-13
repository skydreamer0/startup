import '@testing-library/jest-dom/vitest';
import { createHash, webcrypto } from 'node:crypto';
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
const listed = (rows: ReturnType<typeof role>[]) => ({
    ...ok(rows), headers: { 'role-set-versioning': 'sha256-v1' },
});
function original(permissions: typeof options) {
    // Independent Node calculation for the browser's Web Crypto header.
    const input = JSON.stringify([roleId, permissions.map(p => p.id).sort()]);
    return '"sha256-' + createHash('sha256').update(input, 'utf8').digest('hex') + '"';
}
const matched = (row: ReturnType<typeof role>, permissions = [first]) => ({
    ...ok(row), headers: { 'Role-Set-Matched': original(permissions) },
});
const conditional = (permissions: typeof options) => ({
    _retry: true, timeout: 15000, headers: { 'If-Match': original(permissions) },
});
const edit = (before: typeof options, after: typeof options) => ({
    roleSet: { permissionIds: after.map(p => p.id).sort(), version: original(before) },
});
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
    vi.stubGlobal('crypto', webcrypto);
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    list = async () => listed([role()]);
    http.get.mockImplementation(async (url: string) => {
        if (url === '/roles') return list();
        if (url === '/roles/permissions') return ok(options);
        throw new Error('Unexpected path');
    });
});
afterEach(() => { cleanup(); client.clear(); vi.unstubAllGlobals(); });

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
        expect(http.put.mock.calls).toEqual([[putUrl, edit([first], [first, second]), conditional([first])]]);
        expect(http.put.mock.calls[0][1]).not.toHaveProperty('permissionIds');
        await act(async () => { write.resolve(matched(role([second, first]))); });
        await waitFor(() => expect(reread).toHaveBeenCalledTimes(1));
        expect(chip(2)).toBeDisabled();
        fireEvent.click(chip(2));
        expect(http.put).toHaveBeenCalledTimes(1);
        await act(async () => { current.resolve(listed([role([second, first])])); });
        await waitFor(() => expect(chip(2)).toBeEnabled());
        expect(chip(1)).toHaveAttribute('aria-pressed', 'true');
        list = async () => listed([role(options)]);
        http.put.mockResolvedValueOnce(matched(role(options), [first, second]));
        fireEvent.click(chip(2));
        await waitFor(() => expect(chip(2)).toHaveAttribute('aria-pressed', 'true'));
        expect(http.put).toHaveBeenLastCalledWith(putUrl, edit([first, second], options),
            conditional([first, second]));
        expect(http.put).toHaveBeenCalledTimes(2);
    });

    it.each([412, 409])('reads the competing set after %i without retrying the original PUT', async status => {
        http.put.mockRejectedValueOnce({ response: { status } });
        render(view());
        await select();
        list = async () => listed([role([third, first])]);
        fireEvent.click(chip(1));
        expect(await screen.findByRole('alert')).toHaveTextContent('權限版本衝突');
        expect(chip(1)).toBeDisabled();
        expect(chip(1)).toHaveAttribute('aria-pressed', 'false');
        expect(chip(2)).toHaveAttribute('aria-pressed', 'true');
        expect(http.put.mock.calls).toEqual([[putUrl, edit([first], [first, second]), conditional([first])]]);
        expect(http.get.mock.calls.filter(([url]) => url === '/roles')).toHaveLength(2);
        fireEvent.click(screen.getByRole('button', { name: /已核對，以目前權限繼續/ }));
        expect(http.put).toHaveBeenCalledTimes(1);
        list = async () => listed([role(options)]);
        http.put.mockResolvedValueOnce(matched(role(options), [first, third]));
        fireEvent.click(chip(1));
        expect(await screen.findByText(/已核對原版本/)).toHaveAttribute('role', 'status');
        expect(http.put).toHaveBeenLastCalledWith(putUrl, edit([first, third], options),
            conditional([first, third]));
        expect(http.put).toHaveBeenCalledTimes(2);
    });

    it('never confirms a conflicted write just because a second editor chose the same resulting set', async () => {
        http.put.mockRejectedValueOnce({ response: { status: 412 } });
        render(view());
        await select();
        list = async () => listed([role([first, second])]);
        fireEvent.click(chip(1));
        expect(await screen.findByRole('alert')).toHaveTextContent('權限版本衝突');
        expect(screen.queryByText(/已核對原版本/)).not.toBeInTheDocument();
        expect(chip(1)).toBeDisabled();
        expect(http.put).toHaveBeenCalledTimes(1);
    });

    it.each(['absent', 'other', 'crypto'])('preserves read-only access when versioning is unavailable (%s)', async kind => {
        if (kind === 'crypto') vi.stubGlobal('crypto', {});
        else list = async () => ({ ...ok([role()]), headers: kind === 'other' ? { 'Role-Set-Versioning': 'sha256-v2' } : {} });
        render(view());
        await select();
        expect(screen.getByText(/目前僅能檢視/)).toBeVisible();
        expect(chip(0)).toHaveAttribute('aria-pressed', 'true');
        expect(chip(1)).toBeDisabled();
        fireEvent.click(chip(1));
        expect(http.put).not.toHaveBeenCalled();
    });

    it.each(['missing', 'different', 'denied', 'unsupported'])('refuses another PUT after a %s condition reply', async kind => {
        if (kind === 'missing') http.put.mockResolvedValueOnce(ok(role([second, first])));
        if (kind === 'different') http.put.mockResolvedValueOnce(matched(role([second, first]), [third]));
        if (kind === 'denied' || kind === 'unsupported') {
            http.put.mockRejectedValueOnce({ response: { status: kind === 'denied' ? 403 : 400 } });
        }
        render(view());
        await select();
        fireEvent.click(chip(1));
        const reread = await screen.findByRole('button', { name: '重新查詢權限' });
        expect(screen.getByText(kind === 'denied' ? /伺服器未允許/ : /伺服器未確認原版本比對/)).toBeVisible();
        expect(http.get.mock.calls.filter(([url]) => url === '/roles')).toHaveLength(1);
        list = async () => listed([role([second, first])]);
        fireEvent.click(reread);
        const reviewed = await screen.findByRole('button', { name: /已核對，以目前權限繼續/ });
        expect(screen.getByRole('alert')).toHaveTextContent('仍無法確認本次修改是否生效');
        fireEvent.click(reviewed);
        expect(chip(2)).toBeDisabled();
        fireEvent.click(chip(2));
        expect(http.put).toHaveBeenCalledTimes(1);
    });

    it('sends even an explicit clear in a shape rejected before a legacy writer can run', async () => {
        http.put.mockImplementationOnce(async (_url, body) => {
            if (Array.isArray(body.permissionIds)) return ok(role([]));
            throw { response: { status: 400, data: { success: false, error: { code: 'VALIDATION_FAILED' } } } };
        });
        render(view());
        await select();
        fireEvent.click(chip(0));
        const reread = await screen.findByRole('button', { name: '重新查詢權限' });
        expect(http.put.mock.calls).toEqual([[putUrl, edit([first], []), conditional([first])]]);
        expect(http.put.mock.calls[0][1]).not.toHaveProperty('permissionIds');
        list = async () => ok([role()]);
        fireEvent.click(reread);
        fireEvent.click(await screen.findByRole('button', { name: /已核對，以目前權限繼續/ }));
        expect(chip(0)).toHaveAttribute('aria-pressed', 'true');
        expect(chip(0)).toBeDisabled();
        expect(http.put).toHaveBeenCalledTimes(1);
    });

    it('keeps the prior intent after a malformed acknowledgement, denied read and failed retry', async () => {
        http.put.mockResolvedValueOnce(matched(role([third])));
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
        list = async () => listed([role([third])]);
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
        list = async () => listed([]);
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
        list = async () => listed([role([third])]);
        if (change === 'generation') act(() => { advanceAuthGeneration(); });
        else page.rerender(change === 'actor' ? view('next') : view('reader', ['read:roles']));
        await select();
        expect(chip(2)).toHaveAttribute('aria-pressed', 'true');
        if (change === 'grant') expect(chip(0)).toBeDisabled();
        await act(async () => { stale.resolve(matched(role([first, second]))); });
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        expect(chip(1)).toHaveAttribute('aria-pressed', 'false');
        expect(http.get.mock.calls.filter(([url]) => url === '/roles')).toHaveLength(2);
        expect(http.put).toHaveBeenCalledTimes(1);
    });

    it('keeps system roles read-only and avoids a new read without role access', async () => {
        list = async () => listed([role([first], true)]);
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
        list = async () => listed([role([{ ...first, action: 'different' }])]);
        render(view());
        expect(await screen.findByRole('alert')).toHaveTextContent('讀取失敗');
        expect(screen.queryByText('Synthetic role')).not.toBeInTheDocument();
        expect(http.put).not.toHaveBeenCalled();
    });
});
