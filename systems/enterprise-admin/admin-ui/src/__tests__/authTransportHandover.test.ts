import axios, { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAdminJsonApiClient } from '../api/requestLifecycle';
import { advanceAuthGeneration, currentAuthGeneration } from '../api/authSession';

function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const originalAdapter = axios.defaults.adapter;
const response = (config: InternalAxiosRequestConfig, data: unknown, status = 200) => ({ config, data, status, statusText: String(status), headers: {} });
const failure = (config: InternalAxiosRequestConfig, status = 401) => new AxiosError('synthetic transport', 'ERR_BAD_REQUEST', config, {}, response(config, {}, status));
const setActor = (actor: string) => { localStorage.setItem('accessToken', `synthetic-access-${actor}`); localStorage.setItem('refreshToken', `synthetic-refresh-${actor}`); };
beforeEach(() => { localStorage.clear(); });
afterEach(() => { axios.defaults.adapter = originalAdapter; localStorage.clear(); });

describe('real Axios interceptor identity handover', () => {
    const options = { baseURL: '/api/v1/admin', accessTokenKey: 'accessToken', refreshTokenKey: 'refreshToken', refreshPath: '/api/v1/admin/auth/refresh', loginPath: '/login' };
    it.each(['no-refresh', 'refresh-rejected', 'ordinary-forbidden'])(
        'preserves the same-origin till after %s and redirects only a lost Admin identity', async mode => {
            const forbidden = mode === 'ordinary-forbidden';
            const generation = currentAuthGeneration();
            const pendingKey = 'pos-checkout-intent-v1:synthetic-scope';
            localStorage.setItem('pos_accessToken', 'synthetic-till');
            localStorage.setItem(pendingKey, 'synthetic-pending');
            localStorage.setItem('admin-ui-theme', 'light');
            const keys = mode === 'refresh-rejected'
                ? { accessTokenKey: 'synthetic-access-slot', refreshTokenKey: 'synthetic-refresh-slot' } : options;
            localStorage.setItem(keys.accessTokenKey, 'synthetic-admin');
            if (mode !== 'no-refresh') localStorage.setItem(keys.refreshTokenKey, 'synthetic-refresh');
            sessionStorage.setItem('demoMode', 'true');
            const api = createAdminJsonApiClient({ ...options, ...keys, loginPath: '#admin-scope-test' });
            let calls = 0, refreshes = 0;
            axios.defaults.adapter = async config => { refreshes++; throw failure(config); };
            api.defaults.adapter = async config => { calls++; throw failure(config, forbidden ? 403 : 401); };
            try {
                await expect(api.get('/reports/cashflow')).rejects.toBeInstanceOf(AxiosError);
                expect(calls).toBe(1);
                expect(refreshes).toBe(mode === 'refresh-rejected' ? 1 : 0);
                expect(currentAuthGeneration()).toBe(generation + (forbidden ? 0 : 1));
                expect(window.location.hash).toBe(forbidden ? '' : '#admin-scope-test');
                expect(localStorage.getItem(keys.accessTokenKey)).toBe(forbidden ? 'synthetic-admin' : null);
                expect(localStorage.getItem(keys.refreshTokenKey)).toBe(forbidden ? 'synthetic-refresh' : null);
                expect(sessionStorage.getItem('demoMode')).toBe(forbidden ? 'true' : null);
                expect(localStorage.getItem('pos_accessToken')).toBe('synthetic-till');
                expect(localStorage.getItem(pendingKey)).toBe('synthetic-pending');
                expect(localStorage.getItem('admin-ui-theme')).toBe('light');
            } finally {
                sessionStorage.removeItem('demoMode');
                window.history.replaceState({}, '', window.location.pathname);
            }
        },
    );
    it.each(['version', 'http'])('an unsupported refresh %s cannot authenticate a replay or clear unrelated pending work', async mode => {
        setActor('A');
        localStorage.setItem('pending-fixture', 'pending');
        let refreshes = 0;
        axios.defaults.adapter = async request => {
            refreshes++;
            return response(request, { success: true, ...(mode === 'version' && { resultVersion: 2 }),
                data: { accessToken: 'unsupported' } }, mode === 'http' ? 202 : 200);
        };
        const api = createAdminJsonApiClient({ ...options, loginPath: '#identity-test-login' });
        let calls = 0;
        api.defaults.adapter = async request => { calls++; throw failure(request); };
        await expect(api.get('/reports/cashflow')).rejects.toBeInstanceOf(AxiosError);
        expect(calls).toBe(1); expect(refreshes).toBe(1);
        expect(localStorage.getItem('accessToken')).toBeNull();
        expect(localStorage.getItem('refreshToken')).toBeNull();
        expect(localStorage.getItem('pending-fixture')).toBe('pending');
        expect(window.location.hash).toBe('#identity-test-login');
        window.history.replaceState({}, '', window.location.pathname);
    });
    for (const resolution of ['success', 'failure'] as const) it(`old in-flight refresh ${resolution} cannot mutate a new actor`, async () => {
        setActor('A');
        const refresh = deferred<ReturnType<typeof response>>();
        const started = deferred<InternalAxiosRequestConfig>();
        axios.defaults.adapter = (async config => { started.resolve(config); return refresh.promise; }) as AxiosAdapter;
        const api = createAdminJsonApiClient({ baseURL: '/api/v1/admin', accessTokenKey: 'accessToken', refreshTokenKey: 'refreshToken', refreshPath: '/api/v1/admin/auth/refresh', loginPath: '/login' });
        let calls = 0;
        api.defaults.adapter = async config => { if (++calls === 1) throw failure(config); return response(config, { privateOldResponse: true }); };
        const pending = api.get('/reports/cashflow').then(() => 'resolved', () => 'rejected');
        const config = await started.promise;
        setActor('B');
        if (resolution === 'success') refresh.resolve(response(config, { success: true, data: { accessToken: 'synthetic-refreshed-A' } }));
        else refresh.reject(new Error('synthetic old refresh failure'));
        await pending;
        expect(localStorage.getItem('accessToken')).toBe('synthetic-access-B');
        expect(localStorage.getItem('refreshToken')).toBe('synthetic-refresh-B');
        expect(calls).toBe(1);
    });
    it('old 401 cannot use the newer actor refresh credential or replay the old request', async () => {
        setActor('A'); const transport = deferred<ReturnType<typeof response>>(); const started = deferred<InternalAxiosRequestConfig>(); let refreshes = 0;
        axios.defaults.adapter = async config => { refreshes++; return response(config, { success: true, data: { accessToken: 'synthetic-refreshed-B' } }); };
        const api = createAdminJsonApiClient({ baseURL: '/api/v1/admin', accessTokenKey: 'accessToken', refreshTokenKey: 'refreshToken', refreshPath: '/api/v1/admin/auth/refresh', loginPath: '/login' });
        let calls = 0;
        api.defaults.adapter = async config => { if (++calls === 1) { started.resolve(config); return transport.promise; } return response(config, { oldRequestReplayedUnderNewActor: true }); };
        const pending = api.get('/reports/cashflow').then(() => 'resolved', () => 'rejected');
        const config = await started.promise; setActor('B'); transport.reject(failure(config)); await pending;
        expect(refreshes).toBe(0); expect(calls).toBe(1); expect(localStorage.getItem('accessToken')).toBe('synthetic-access-B');
    });
    it('same-token ABA handover invalidates an old request before it can refresh', async () => {
        setActor('A'); const pending = deferred<ReturnType<typeof response>>(); let config!: InternalAxiosRequestConfig; let refreshes = 0;
        axios.defaults.adapter = async request => { refreshes++; return response(request, {}); }; const api = createAdminJsonApiClient(options);
        api.defaults.adapter = async request => { config = request; return pending.promise; };
        const result = api.get('/reports/cashflow').catch(error => error); expect(config).toBeDefined(); advanceAuthGeneration(); setActor('A'); pending.reject(failure(config));
        expect(axios.isCancel(await result)).toBe(true); expect(refreshes).toBe(0); expect(localStorage.getItem('accessToken')).toBe('synthetic-access-A');
    });
    it('stale stamped replay is a cancellation before any second HTTP dispatch', async () => {
        setActor('A'); const api = createAdminJsonApiClient(options); let config!: InternalAxiosRequestConfig; let calls = 0;
        api.defaults.adapter = async request => { calls++; config = request; return response(request, {}); };
        await api.get('/reports/cashflow'); advanceAuthGeneration(); const error = await api(config).catch(value => value);
        expect(axios.isCancel(error)).toBe(true); expect(calls).toBe(1);
    });
    it('private refresh snapshots are absent from serialized request errors', async () => {
        setActor('A'); const api = createAdminJsonApiClient(options);
        api.defaults.adapter = async request => { throw failure(request, 500); };
        const error = await api.get('/reports/cashflow').catch(value => value);
        expect(JSON.stringify(error)).not.toContain('synthetic-refresh-A');
        expect(JSON.stringify(error.config)).not.toContain('synthetic-refresh-A');
        expect(Object.keys(error.config)).not.toContain('_authSession');
    });
    it('ordinary current-session refresh retries once and carries cancellation to its real adapter', async () => {
        setActor('A'); const controller = new AbortController(); let refreshes = 0;
        axios.defaults.adapter = async request => { refreshes++; expect(request.signal).toBe(controller.signal); return response(request, { success: true, data: { accessToken: 'synthetic-refreshed-A' } }); };
        const api = createAdminJsonApiClient(options); let calls = 0;
        api.defaults.adapter = async request => { if (++calls === 1) throw failure(request); expect(request.headers.Authorization).toBe('Bearer synthetic-refreshed-A'); return response(request, { ok: true }); };
        expect((await api.get('/reports/cashflow', { signal: controller.signal })).data).toEqual({ ok: true }); expect(calls).toBe(2); expect(refreshes).toBe(1);
    });
    for (const method of ['post', 'put', 'patch', 'delete']) it(method + ' cannot be replayed by a refresh even without a retry flag', async () => {
        setActor('A');
        let refreshes = 0;
        axios.defaults.adapter = async request => {
            refreshes++;
            return response(request, { success: true, data: { accessToken: 'synthetic-refreshed-A' } });
        };
        const api = createAdminJsonApiClient(options);
        let calls = 0;
        api.defaults.adapter = async request => {
            if (++calls === 1) throw failure(request);
            return response(request, { success: true });
        };
        await expect(api.request({ method, url: '/users' })).rejects.toBeInstanceOf(AxiosError);
        expect(calls).toBe(1);
        expect(refreshes).toBe(0);
    });
    for (const endpoint of ['/auth/login', '/auth/logout', '/auth/refresh']) it(`${endpoint} denial never triggers automatic identity refresh/replay`, async () => {
        setActor('A'); let refreshes = 0; axios.defaults.adapter = async request => { refreshes++; return response(request, {}); };
        const api = createAdminJsonApiClient(options); let calls = 0; api.defaults.adapter = async request => { calls++; throw failure(request); };
        await expect(api.post(endpoint, {})).rejects.toBeInstanceOf(AxiosError); expect(calls).toBe(1); expect(refreshes).toBe(0); expect(localStorage.getItem('accessToken')).toBe('synthetic-access-A');
    });
});
