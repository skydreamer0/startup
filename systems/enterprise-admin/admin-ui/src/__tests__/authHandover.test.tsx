import '@testing-library/jest-dom/vitest';
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../hooks/useAuth';
import { useAuth } from '../hooks/authContext';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../api/client', () => ({ default: { get, post } }));
function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}
const person = (id: string) => ({ id, email: `${id}@example.test`, fullName: id });
const profile = (id: string) => ({ status: 200, data: { success: true, data: { ...person(id), status: 'active',
    lastLoginAt: null, createdAt: '2026-01-01T00:00:00.000Z', roles: [], permissions: ['read:reports'] } } });
const pair = (id: string) => ({ status: 200, data: { success: true, data: { accessToken: `synthetic-access-${id}`,
    refreshToken: `synthetic-refresh-${id}`, user: person(id) } } });
function Harness() {
    const { user, loading, login, logout, demoLogin } = useAuth();
    return <><output aria-label="identity">{user?.id ?? 'anonymous'}</output><output aria-label="loading">{String(loading)}</output>
        <button onClick={demoLogin}>Demo</button>
        <button onClick={logout}>Logout</button><button onClick={() => { void login('reader-b@example.test', 'synthetic-password').catch(() => {}); }}>Login B</button>
        <button onClick={() => { void login('reader-c@example.test', 'synthetic-password').catch(() => {}); }}>Login C</button></>;
}
beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); sessionStorage.clear(); post.mockResolvedValue(pair('reader-b')); });
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

describe('real AuthProvider identity generation', () => {
    it.each(['logout', 'login-denied', 'profile-denied', 'profile-error', 'orphan-refresh', 'demo', 'restore-demo'])(
        'clears only Admin authentication on %s and keeps same-origin pending work', async mode => {
            const demo = mode === 'demo' || mode === 'restore-demo';
            vi.stubEnv('VITE_DEMO_MODE', demo ? 'true' : 'false');
            const pendingKey = 'pos-checkout-intent-v1:synthetic-scope';
            localStorage.setItem('pos_accessToken', 'synthetic-till');
            localStorage.setItem(pendingKey, 'synthetic-pending');
            localStorage.setItem('admin-ui-theme', 'dark');
            sessionStorage.setItem('store-policy-command/v1/reader-a', 'synthetic-pointer');
            if (mode !== 'orphan-refresh') localStorage.setItem('accessToken', 'synthetic-access');
            localStorage.setItem('refreshToken', 'synthetic-refresh');
            if (mode === 'restore-demo') sessionStorage.setItem('demoMode', 'true');
            get.mockResolvedValue(profile('reader-a'));
            if (mode === 'profile-denied' || mode === 'profile-error') {
                get.mockRejectedValueOnce({ response: { status: mode === 'profile-denied' ? 403 : 503 } });
            }
            render(<AuthProvider><Harness /></AuthProvider>);
            await waitFor(() => expect(screen.getByLabelText('loading')).toHaveTextContent('false'));
            if (mode === 'logout' || mode === 'login-denied' || mode === 'demo') {
                expect(screen.getByLabelText('identity')).toHaveTextContent('reader-a');
                if (mode === 'login-denied') post.mockRejectedValueOnce({ response: { status: 401 } });
                const name = mode === 'logout' ? 'Logout' : mode === 'demo' ? 'Demo' : 'Login B';
                await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
            }
            expect(get).toHaveBeenCalledTimes(mode === 'orphan-refresh' || mode === 'restore-demo' ? 0 : 1);
            expect(post).toHaveBeenCalledTimes(mode === 'logout' || mode === 'login-denied' ? 1 : 0);
            expect(screen.getByLabelText('identity')).toHaveTextContent(demo ? 'demo-user-local' : 'anonymous');
            expect(screen.getByLabelText('loading')).toHaveTextContent('false');
            expect(localStorage.getItem('accessToken')).toBeNull();
            expect(localStorage.getItem('refreshToken')).toBeNull();
            expect(sessionStorage.getItem('demoMode')).toBe(demo ? 'true' : null);
            expect(localStorage.getItem('pos_accessToken')).toBe('synthetic-till');
            expect(localStorage.getItem(pendingKey)).toBe('synthetic-pending');
            expect(localStorage.getItem('admin-ui-theme')).toBe('dark');
            expect(sessionStorage.getItem('store-policy-command/v1/reader-a')).toBe('synthetic-pointer');
        },
    );
    for (const mode of ['login-version', 'profile-version', 'different-profile'] as const) {
        it(`${mode} cannot install credentials or erase an unrelated pending intent`, async () => {
            const login = pair('reader-b');
            const me = profile(mode === 'different-profile' ? 'reader-c' : 'reader-b');
            post.mockResolvedValue(mode === 'login-version' ? { status: 200, data: { ...login.data, version: 2 } } : login);
            get.mockResolvedValue(mode === 'profile-version' ? { status: 200, data: { ...me.data, schemaVersion: 2 } } : me);
            localStorage.setItem('pending-fixture', 'pending');
            render(<AuthProvider><Harness /></AuthProvider>);
            await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Login B' })); });
            expect(post).toHaveBeenCalledTimes(1);
            expect(get).toHaveBeenCalledTimes(mode === 'login-version' ? 0 : 1);
            expect(screen.getByLabelText('identity')).toHaveTextContent('anonymous');
            expect(localStorage.getItem('accessToken')).toBeNull();
            expect(localStorage.getItem('refreshToken')).toBeNull();
            expect(localStorage.getItem('pending-fixture')).toBe('pending');
        });
    }
    it('late initial profile cannot resurrect a logged-out actor', async () => {
        localStorage.setItem('accessToken', 'synthetic-access-reader-a');
        const old = deferred<ReturnType<typeof profile>>(); get.mockReturnValue(old.promise);
        render(<AuthProvider><Harness /></AuthProvider>); await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
        fireEvent.click(screen.getByRole('button', { name: 'Logout' }));
        await act(async () => { old.resolve(profile('reader-a')); });
        expect(screen.getByLabelText('identity')).toHaveTextContent('anonymous');
        expect(localStorage.getItem('accessToken')).toBeNull();
    });
    it('late old profile error cannot clear the new actor token pair', async () => {
        localStorage.setItem('accessToken', 'synthetic-access-reader-a');
        const old = deferred<ReturnType<typeof profile>>(); get.mockReturnValueOnce(old.promise).mockResolvedValue(profile('reader-b'));
        render(<AuthProvider><Harness /></AuthProvider>); await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
        fireEvent.click(screen.getByRole('button', { name: 'Login B' }));
        await waitFor(() => expect(screen.getByLabelText('identity')).toHaveTextContent('reader-b'));
        await act(async () => { old.reject(new Error('synthetic old transport failure')); });
        expect(localStorage.getItem('accessToken')).toBe('synthetic-access-reader-b');
        expect(localStorage.getItem('refreshToken')).toBe('synthetic-refresh-reader-b');
        expect(screen.getByLabelText('identity')).toHaveTextContent('reader-b');
    });
    it('late login reply cannot install credentials after logout', async () => {
        const old = deferred<ReturnType<typeof pair>>(); post.mockImplementation((path: string) => path === '/auth/login'
            ? old.promise : Promise.resolve({ status: 200, data: { success: true, data: { message: 'Logged out successfully' } } }));
        get.mockResolvedValue(profile('reader-b'));
        render(<AuthProvider><Harness /></AuthProvider>);
        fireEvent.click(screen.getByRole('button', { name: 'Login B' }));
        await waitFor(() => expect(post.mock.calls.some(call => call[0] === '/auth/login' && call[1]?.email === 'reader-b@example.test')).toBe(true));
        fireEvent.click(screen.getByRole('button', { name: 'Logout' }));
        await act(async () => { old.resolve(pair('reader-b')); });
        expect(localStorage.getItem('accessToken')).toBeNull();
        expect(localStorage.getItem('refreshToken')).toBeNull();
        expect(screen.getByLabelText('identity')).toHaveTextContent('anonymous');
    });
    it('logout aborts the pending profile transport and ends loading', async () => {
        localStorage.setItem('accessToken', 'synthetic-access-reader-a');
        get.mockReturnValue(new Promise(() => {})); render(<AuthProvider><Harness /></AuthProvider>);
        const signal = get.mock.calls[0][1].signal as AbortSignal;
        fireEvent.click(screen.getByRole('button', { name: 'Logout' }));
        expect(signal.aborted).toBe(true); expect(screen.getByLabelText('loading')).toHaveTextContent('false');
    });
    for (const result of ['success', 'failure'] as const) it(`older login ${result} cannot replace or clear the newest login`, async () => {
        const old = deferred<ReturnType<typeof pair>>(); post.mockImplementation((_path: string, body: { email: string }) => body.email.startsWith('reader-b') ? old.promise : Promise.resolve(pair('reader-c')));
        get.mockResolvedValue(profile('reader-c')); render(<AuthProvider><Harness /></AuthProvider>);
        fireEvent.click(screen.getByRole('button', { name: 'Login B' })); const signal = post.mock.calls[0][2].signal as AbortSignal;
        fireEvent.click(screen.getByRole('button', { name: 'Login C' })); await waitFor(() => expect(screen.getByLabelText('identity')).toHaveTextContent('reader-c'));
        expect(signal.aborted).toBe(true);
        await act(async () => { if (result === 'success') old.resolve(pair('reader-b')); else old.reject(new Error('synthetic login failure')); });
        expect(localStorage.getItem('accessToken')).toBe('synthetic-access-reader-c'); expect(screen.getByLabelText('identity')).toHaveTextContent('reader-c');
    });
    it('new login hides the prior profile immediately and a current failure leaves no prior identity', async () => {
        localStorage.setItem('accessToken', 'synthetic-access-reader-a'); get.mockResolvedValue(profile('reader-a'));
        const next = deferred<ReturnType<typeof pair>>(); post.mockReturnValue(next.promise); render(<AuthProvider><Harness /></AuthProvider>);
        await waitFor(() => expect(screen.getByLabelText('identity')).toHaveTextContent('reader-a'));
        fireEvent.click(screen.getByRole('button', { name: 'Login B' })); expect(screen.getByLabelText('identity')).toHaveTextContent('anonymous'); expect(screen.getByLabelText('loading')).toHaveTextContent('false');
        await act(async () => { next.reject(new Error('synthetic denied')); });
        expect(localStorage.getItem('accessToken')).toBeNull(); expect(screen.getByLabelText('identity')).toHaveTextContent('anonymous'); expect(screen.getByLabelText('loading')).toHaveTextContent('false');
    });
    it('unmount aborts a pending login and its later reply writes no credentials', async () => {
        const pending = deferred<ReturnType<typeof pair>>(); post.mockReturnValue(pending.promise);
        const view = render(<AuthProvider><Harness /></AuthProvider>); fireEvent.click(screen.getByRole('button', { name: 'Login B' }));
        const signal = post.mock.calls[0][2].signal as AbortSignal; view.unmount(); expect(signal.aborted).toBe(true);
        await act(async () => { pending.resolve(pair('reader-b')); }); expect(localStorage.getItem('accessToken')).toBeNull(); expect(get).not.toHaveBeenCalled();
    });
    it('StrictMode discarded startup profile cannot overwrite the current profile', async () => {
        localStorage.setItem('accessToken', 'synthetic-access-reader-b'); const old = deferred<ReturnType<typeof profile>>(); get.mockReturnValueOnce(old.promise).mockResolvedValue(profile('reader-b'));
        render(<StrictMode><AuthProvider><Harness /></AuthProvider></StrictMode>);
        await waitFor(() => expect(screen.getByLabelText('identity')).toHaveTextContent('reader-b'));
        expect(get.mock.calls[0][1].signal.aborted).toBe(true);
        await act(async () => { old.resolve(profile('reader-a')); }); expect(screen.getByLabelText('identity')).toHaveTextContent('reader-b');
    });
});
