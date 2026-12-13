import { beforeEach, describe, expect, it, vi } from 'vitest';

const requestUse = vi.fn();
const responseUse = vi.fn();
const createdClient = {
  interceptors: {
    request: { use: requestUse },
    response: { use: responseUse },
  },
};

vi.mock('axios', () => ({
  default: {
    create: vi.fn(() => createdClient),
  },
}));

describe('api client', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    localStorage.clear();
    window.history.pushState({}, '', '/');
  });

  it('creates the POS admin API client with JSON defaults', async () => {
    const axios = (await import('axios')).default;

    await import('../api/client');

    expect(axios.create).toHaveBeenCalledWith({
      baseURL: '/api/v1/admin',
      headers: { 'Content-Type': 'application/json' },
    });
  });

  it('adds Authorization header when a POS token exists', async () => {
    localStorage.setItem('pos_accessToken', 'token-1');
    await import('../api/client');
    const onRequest = requestUse.mock.calls[0][0] as (config: { headers: Record<string, string> }) => unknown;
    const config: { headers: Record<string, string> } = { headers: {} };

    expect(onRequest(config)).toBe(config);
    expect(config.headers.Authorization).toBe('Bearer token-1');
  });

  it('does not add Authorization header when token is missing', async () => {
    await import('../api/client');
    const onRequest = requestUse.mock.calls[0][0] as (config: { headers: Record<string, string> }) => unknown;
    const config: { headers: Record<string, string> } = { headers: {} };

    onRequest(config);

    expect(config.headers.Authorization).toBeUndefined();
  });

  it('clears token and redirects to login on 401 responses', async () => {
    localStorage.setItem('pos_accessToken', 'token-1');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await import('../api/client');
    const onRejected = responseUse.mock.calls[0][1] as (error: { response?: { status: number } }) => Promise<never>;

    await expect(onRejected({ response: { status: 401 } })).rejects.toEqual({ response: { status: 401 } });

    expect(localStorage.getItem('pos_accessToken')).toBeNull();
  });

  it('expires only the current POS login on 401, preserving other apps and pending sales', async () => {
    const retained = {
      accessToken: 'synthetic-admin',
      refreshToken: 'synthetic-refresh',
      'pos-checkout-intent-v1:tenant-1:cashier-1': 'pending-sale',
      'pos-checkout-intent-v1:tenant-2:cashier-2': 'other-sale',
    };
    for (const [key, value] of Object.entries(retained)) localStorage.setItem(key, value);
    localStorage.setItem('pos_accessToken', 'initial');
    const { createPosJsonApiClient } = await import('../api/requestLifecycle');
    createPosJsonApiClient({ baseURL: '/api/v1/admin', accessTokenKey: 'pos_accessToken', loginPath: '#pos-login' });
    const config = requestUse.mock.calls[0][0]({ headers: {}, method: 'post', url: '/pos/checkout' });
    const failure = { config, response: { status: 401 } };
    await expect(responseUse.mock.calls[0][1](failure)).rejects.toBe(failure);
    expect(window.location.hash).toBe('#pos-login');
    expect(localStorage.getItem('pos_accessToken')).toBeNull();
    for (const [key, value] of Object.entries(retained)) expect(localStorage.getItem(key)).toBe(value);
  });

  it.each([true, false])('preserves a later login on a delayed 401 (first login present: %s)', async (signedIn) => {
    if (signedIn) localStorage.setItem('pos_accessToken', 'initial');
    await import('../api/client');
    const config = requestUse.mock.calls[0][0]({ headers: {}, url: '/pos/checkout' });
    localStorage.setItem('pos_accessToken', 'replacement');
    const failure = { config, response: { status: 401 } };
    await expect(responseUse.mock.calls[0][1](failure)).rejects.toBe(failure);
    expect(localStorage.getItem('pos_accessToken')).toBe('replacement');
  });

  it.each([
    ['get', '/pos/recommendations/customer-1', 'FORBIDDEN', false, 1],
    ['get', '/pos/packages/lookup', 'FORBIDDEN', false, 1],
    ['get', '/pos/products/lookup', 'FORBIDDEN', false, 1],
    ['get', '/orders/1', 'FORBIDDEN', false, 0],
    ['get', '/pos/recommendations', 'UNKNOWN', false, 0],
    ['get', '/pos/checkout-context', 'FORBIDDEN', false, 1],
    ['get', '/pos/reorder-forecast?limit=8', 'PLAN_UPGRADE_REQUIRED', false, 0],
    ['post', '/pos/orders/1/refund', 'FORBIDDEN', false, 0],
    ['get', '/pos/checkout-context', 'FORBIDDEN', true, 0],
  ] as const)('checks the current cashier on %s %s %s (changed: %s)', async (method, url, code, changed, count) => {
    localStorage.setItem('pos_accessToken', 'initial');
    await import('../api/client');
    const { checkoutAccessLost } = await import('../api/requestLifecycle');
    const config = requestUse.mock.calls[0][0]({ headers: {}, method, url });
    const listener = vi.fn();
    window.addEventListener(checkoutAccessLost, listener);
    try {
      if (changed) localStorage.setItem('pos_accessToken', 'other');
      const failure = { config, response: { status: 403, data: { success: false, error: { code } } } };
      await expect(responseUse.mock.calls[0][1](failure)).rejects.toBe(failure);
      expect(listener).toHaveBeenCalledTimes(count);
      expect(localStorage.getItem('pos_accessToken')).toBe(changed ? 'other' : 'initial');
    } finally {
      window.removeEventListener(checkoutAccessLost, listener);
    }
  });

  it('lets exempt 401 responses reach the caller without clearing POS auth', async () => {
    localStorage.setItem('pos_accessToken', 'token-1');
    const { createPosJsonApiClient } = await import('../api/requestLifecycle');

    createPosJsonApiClient({
      baseURL: '/api/v1/admin',
      accessTokenKey: 'pos_accessToken',
      loginPath: '/login',
      authRedirectExemptPaths: ['/pos/staff-login'],
    });
    const onRejected = responseUse.mock.calls[0][1] as (error: {
      config?: { url?: string };
      response?: { status: number };
    }) => Promise<never>;
    const error = { config: { url: '/pos/staff-login' }, response: { status: 401 } };

    await expect(onRejected(error)).rejects.toEqual(error);

    expect(localStorage.getItem('pos_accessToken')).toBe('token-1');
  });
});
