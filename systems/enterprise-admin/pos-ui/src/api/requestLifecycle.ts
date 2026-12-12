import axios, { type AxiosError, type AxiosInstance } from 'axios';

export const checkoutAccessLost = 'pos:checkout-access-lost';

// These reads are gated by manage:pos. A plan limitation has a different
// machine code, as do denials for a specific refund, reservation or day.
function lostCheckoutAccess(error: AxiosError) {
  if (error.response?.status !== 403 || error.config?.method?.toLowerCase() !== 'get') return false;
  const payload = error.response.data as { success?: unknown; error?: { code?: unknown } } | null;
  if (payload?.success !== false || payload.error?.code !== 'FORBIDDEN') return false;
  const path = error.config.url?.split('?')[0] ?? '';
  return /^\/pos\/(?:checkout-context|categories|products|staff|shift\/active|orders\/today|customer-lookup|recommendations(?:\/[^/]+)?|reorder-forecast)$/.test(path);
}

export interface PosJsonClientOptions {
  baseURL: string;
  accessTokenKey: string;
  loginPath: string;
  authRedirectExemptPaths?: string[];
}

function clearPosAuthAndRedirect(accessTokenKey: string, loginPath: string): void {
  localStorage.removeItem(accessTokenKey);
  window.location.href = loginPath;
}

export function createPosJsonApiClient(options: PosJsonClientOptions): AxiosInstance {
  const api = axios.create({
    baseURL: options.baseURL,
    headers: { 'Content-Type': 'application/json' },
  });

  api.interceptors.request.use((config) => {
    const token = localStorage.getItem(options.accessTokenKey);
    if (token) config.headers.Authorization = `Bearer ${token}`;
    return config;
  });

  api.interceptors.response.use(
    (response) => response,
    async (error: AxiosError) => {
      const requestUrl = error.config?.url ?? '';
      const isAuthRedirectExempt = options.authRedirectExemptPaths?.some((path) => requestUrl === path);
      const unauthorized = error.response?.status === 401 && !isAuthRedirectExempt;
      if (unauthorized || lostCheckoutAccess(error)) {
        // A response from a previous checkout must not sign out the next cashier.
        const current = localStorage.getItem(options.accessTokenKey);
        if (!error.config || error.config.headers?.Authorization === (current ? `Bearer ${current}` : undefined)) {
          window.dispatchEvent(new Event(checkoutAccessLost));
          if (unauthorized) clearPosAuthAndRedirect(options.accessTokenKey, options.loginPath);
        }
      }
      return Promise.reject(error);
    },
  );

  return api;
}
