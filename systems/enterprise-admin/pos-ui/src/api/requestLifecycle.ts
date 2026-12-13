import axios, { type AxiosError, type AxiosInstance } from 'axios';

export const checkoutAccessLost = 'pos:checkout-access-lost';

// The POS router gates reads with manage:pos. Treat a FORBIDDEN reply as
// a lost checkout context. A plan limitation has a separate machine code.
function lostCheckoutAccess(error: AxiosError) {
  if (error.response?.status !== 403 || error.config?.method?.toLowerCase() !== 'get') return false;
  const payload = error.response.data as { success?: unknown; error?: { code?: unknown } } | null;
  if (payload?.success !== false || payload.error?.code !== 'FORBIDDEN') return false;
  return error.config.url?.startsWith('/pos/') === true;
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
