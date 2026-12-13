import { useState, useEffect, useRef, type ReactNode } from 'react';
import { identityApi } from '../api/identity';
import { advanceAuthGeneration, clearAdminIdentity, currentAuthGeneration } from '../api/authSession';
import { AuthContext, type User } from './authContext';
import { createDemoUser, isDemoModeEnabled } from './authDemo';

type AuthOperation = { generation: number; controller: AbortController };

export function AuthProvider({ children }: { children: ReactNode }) {
    const [user, setUser] = useState<User | null>(null);
    const [loading, setLoading] = useState(true);
    const operation = useRef<AuthOperation | null>(null);

    function beginOperation(): AuthOperation {
        operation.current?.controller.abort();
        const next = { generation: advanceAuthGeneration(), controller: new AbortController() };
        operation.current = next;
        return next;
    }

    function isCurrent(subject: AuthOperation): boolean {
        return operation.current === subject && !subject.controller.signal.aborted
            && subject.generation === currentAuthGeneration();
    }

    useEffect(() => {
        const subject = beginOperation();
        const demoActive = sessionStorage.getItem('demoMode') === 'true';
        if (demoActive && isDemoModeEnabled()) {
            enterDemo();
        } else {
            sessionStorage.removeItem('demoMode');
            const token = localStorage.getItem('accessToken');
            if (token) {
                void loadProfile(subject).catch(() => {});
            } else {
                clearAdminIdentity();
                setLoading(false);
            }
        }
        return () => {
            const current = operation.current;
            current?.controller.abort();
            if (current?.generation === currentAuthGeneration()) advanceAuthGeneration();
            operation.current = null;
        };
    }, []);

    async function loadProfile(subject: AuthOperation, expected?: Pick<User, 'id' | 'email'>) {
        try {
            const profile = await identityApi.profile(subject.controller.signal, expected);
            if (isCurrent(subject)) setUser(profile);
        } catch (error) {
            if (!isCurrent(subject)) return;
            clearAdminIdentity();
            setUser(null);
            throw error;
        } finally {
            if (isCurrent(subject)) setLoading(false);
        }
    }

    async function login(email: string, password: string) {
        const subject = beginOperation();
        setUser(null);
        // LoginPage owns its submitting state; keeping it mounted preserves its error UI.
        setLoading(false);
        sessionStorage.removeItem('demoMode');
        try {
            const result = await identityApi.login(email, password, subject.controller.signal);
            if (!isCurrent(subject)) return;
            const { accessToken, refreshToken } = result;
            localStorage.setItem('accessToken', accessToken);
            localStorage.setItem('refreshToken', refreshToken);
            await loadProfile(subject, result.user);
        } catch (error) {
            if (!isCurrent(subject)) return;
            clearAdminIdentity();
            setUser(null);
            throw error;
        } finally {
            if (isCurrent(subject)) setLoading(false);
        }
    }

    function enterDemo() {
        clearAdminIdentity();
        sessionStorage.setItem('demoMode', 'true');
        setUser(createDemoUser());
        setLoading(false);
    }

    function demoLogin() {
        if (!isDemoModeEnabled()) return;
        beginOperation();
        enterDemo();
    }

    function logout() {
        beginOperation();
        // The client captures this identity synchronously before local credentials are cleared.
        void identityApi.logout().catch(() => {});
        clearAdminIdentity();
        setUser(null);
        setLoading(false);
    }

    function hasPermission(perm: string) {
        return user?.permissions.includes('*') || user?.permissions.includes(perm) || false;
    }

    return (
        <AuthContext.Provider value={{ user, loading, login, demoLogin, logout, hasPermission }}>
            {children}
        </AuthContext.Provider>
    );
}
