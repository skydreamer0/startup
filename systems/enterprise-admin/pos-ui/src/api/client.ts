import { posLocation } from '../posLocation';
import { createPosJsonApiClient } from './requestLifecycle';

const api = createPosJsonApiClient({
  baseURL: '/api/v1/admin',
  accessTokenKey: 'pos_accessToken',
  loginPath: posLocation('/login'),
  authRedirectExemptPaths: ['/pos/staff-login','/auth/login'],
});

export default api;
