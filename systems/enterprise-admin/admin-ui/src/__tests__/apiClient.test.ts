import { beforeEach, describe, expect, it, vi } from 'vitest';

const requestUse = vi.fn();
const responseUse = vi.fn();
const createdClient = Object.assign(vi.fn(), {
    interceptors: {
        request: { use: requestUse },
        response: { use: responseUse },
    },
});
const axiosPost = vi.fn();

vi.mock('axios', async (importOriginal) => ({
    ...(await importOriginal<typeof import('axios')>()),
    default: {
        create: vi.fn(() => createdClient),
        post: axiosPost,
    },
}));

describe('admin api client', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        localStorage.clear();
        window.history.pushState({}, '', '/');
    });

    it('creates the admin API client with JSON defaults', async () => {
        const axios = (await import('axios')).default;

        await import('../api/client');

        expect(axios.create).toHaveBeenCalledWith({
            baseURL: '/api/v1/admin',
            headers: { 'Content-Type': 'application/json' },
        });
    });

    it('adds Authorization header from admin token storage', async () => {
        localStorage.setItem('accessToken', 'admin-token');
        await import('../api/client');
        const onRequest = requestUse.mock.calls[0][0] as (config: { headers: Record<string, string> }) => unknown;
        const config: { headers: Record<string, string> } = { headers: {} };

        expect(onRequest(config)).toBe(config);
        expect(config.headers.Authorization).toBe('Bearer admin-token');
    });

    it('refreshes an expired access token and retries the original GET', async () => {
        localStorage.setItem('refreshToken', 'refresh-token');
        axiosPost.mockResolvedValue({ status: 200, data: { success: true, data: { accessToken: 'new-token' } } });
        await import('../api/client');
        const onRejected = responseUse.mock.calls[0][1] as (error: {
            config: { headers: Record<string, string>; _retry?: boolean };
            response?: { status: number };
        }) => Promise<unknown>;
        const originalRequest: { method: string; headers: Record<string, string>; _retry?: boolean } = { method: 'get', headers: {} };

        // Error handlers receive the configuration already stamped by the real request interceptor.
        requestUse.mock.calls[0][0](originalRequest);

        await onRejected({ config: originalRequest, response: { status: 401 } });

        expect(axiosPost).toHaveBeenCalledWith('/api/v1/admin/auth/refresh', { refreshToken: 'refresh-token' }, { signal: undefined });
        expect(localStorage.getItem('accessToken')).toBe('new-token');
        expect(originalRequest.headers.Authorization).toBe('Bearer new-token');
        expect(createdClient).toHaveBeenCalledTimes(1);
        expect(createdClient).toHaveBeenCalledWith(originalRequest);
    });

    it('dispatches plan upgrade events for gated 403 responses', async () => {
        const listener = vi.fn();
        window.addEventListener('plan-upgrade-required', listener);
        await import('../api/client');
        const onRejected = responseUse.mock.calls[0][1] as (error: unknown) => Promise<never>;
        const error = {
            response: {
                status: 403,
                data: { error: { code: 'PLAN_UPGRADE_REQUIRED', message: 'Upgrade to Pro' } },
            },
        };

        await expect(onRejected(error)).rejects.toEqual(error);

        expect(listener).toHaveBeenCalledOnce();
        expect((listener.mock.calls[0][0] as CustomEvent).detail).toEqual({ message: 'Upgrade to Pro' });
        window.removeEventListener('plan-upgrade-required', listener);
    });
});
