import type { ReactNode } from 'react';
import { AuthContext } from '../../hooks/authContext';

export function CatalogTestSession({ children, permissions = [
    'read:products', 'read:suppliers', 'create:products', 'update:products',
] }: { children: ReactNode; permissions?: string[] }) {
    return <AuthContext.Provider value={{
        user: { id: 'synthetic-reader', email: 'reader@example.invalid', fullName: '測試人員', roles: [], permissions },
        hasPermission: permission => permissions.includes(permission), loading: false,
        login: async () => {}, logout() {}, demoLogin() {},
    }}>{children}</AuthContext.Provider>;
}
