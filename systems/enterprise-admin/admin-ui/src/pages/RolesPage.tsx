import { useLayoutEffect, useRef, useState } from 'react';
import { identityApi } from '../api/identity';
import { currentAuthGeneration } from '../api/authSession';
import ReportReadNotice from '../components/ReportReadNotice';
import { useAuth } from '../hooks/authContext';
import { useGuardedRead } from '../hooks/useGuardedRead';
import { useReaderSession } from '../hooks/useReaderSession';

type Role = Awaited<ReturnType<typeof identityApi.roles>>[number];
type Permission = Role['permissions'][number];
type Replacement = { roleId: string; permissionIds: string[] };

export default function RolesPage() {
    const { user, loading, scope } = useReaderSession();
    const { hasPermission } = useAuth();
    if (loading) return <p role="status">正在確認登入…</p>;
    if (!user || !hasPermission('read:roles')) return <p role="alert">無法讀取角色，請確認權限。</p>;
    return <RoleEditor key={scope} scope={scope} editable={hasPermission('update:roles')} />;
}

function RoleEditor({ scope, editable }: { scope: string; editable: boolean }) {
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [phase, setPhase] = useState<'idle' | 'saving' | 'checking' | 'unknown' | 'changed'>('idle');
    const [notice, setNotice] = useState('');
    const pending = useRef<Replacement | null>(null);
    const active = useRef(false);
    const generation = currentAuthGeneration();
    useLayoutEffect(() => {
        active.current = true;
        return () => { active.current = false; };
    }, []);
    const current = () => active.current && generation === currentAuthGeneration();

    const rolesQuery = useGuardedRead({
        queryKey: ['roles', scope],
        gcTime: 0,
        retry: false,
        queryFn: async ({ signal }) => {
            const [roles, permissions] = await Promise.all([identityApi.roles(signal), identityApi.permissions(signal)]);
            const byId = new Map(permissions.map(p => [p.id, p]));
            if (byId.size !== permissions.length || new Set(roles.map(role => role.id)).size !== roles.length
                || roles.some(role => new Set(role.permissions.map(p => p.id)).size !== role.permissions.length
                    || role.permissions.some(p => {
                        const known = byId.get(p.id);
                        return !known || p.action !== known.action || p.resource !== known.resource;
                    }))) throw new Error('角色權限與清單不一致');
            return { roles, permissions };
        },
    });

    const rolesData = rolesQuery.data;
    const roles = rolesData?.roles || [];
    const selectedRole = roles.find(role => role.id === selectedId);
    const allPermissions = rolesData?.permissions || [];
    const locked = phase !== 'idle' || rolesQuery.isFetching;

    function isAssigned(role: Role, perm: Permission) {
        return role.permissions.some(p => p.id === perm.id);
    }

    async function readBack() {
        const intent = pending.current;
        if (!current()) return;
        if (intent) setPhase('checking');
        const fresh = await rolesQuery.refetch({ throwOnError: true }).catch(() => null);
        if (!current() || !intent || pending.current !== intent) return;
        if (!fresh?.isSuccess || !fresh.data || fresh.isFetching) {
            setPhase('unknown');
            return;
        }
        const row = fresh.data.roles.find(role => role.id === intent.roleId);
        if (!row) {
            setSelectedId(null);
            setNotice('查回的清單已無此角色，請核對角色狀態。');
        } else if (row.permissions.length === intent.permissionIds.length
            && row.permissions.map(p => p.id).sort().every((id, i) => id === intent.permissionIds[i])) {
            setNotice('已查回目前權限，與本次送出的組合一致。');
        } else {
            setPhase('changed');
            return;
        }
        pending.current = null;
        setPhase('idle');
    }

    async function togglePermission(role: Role, perm: Permission) {
        // The endpoint replaces the entire set. Never base a second click
        // on the snapshot from before the previous write.
        if (!current() || !editable || role.isSystem || locked || pending.current) return;
        const ids = role.permissions.map(p => p.id);
        const permissionIds = (ids.includes(perm.id) ? ids.filter(id => id !== perm.id) : [...ids, perm.id]).sort();
        pending.current = { roleId: role.id, permissionIds };
        setPhase('saving');
        setNotice('');
        try {
            await identityApi.replacePermissions(role.id, permissionIds);
            if (current()) await readBack();
        } catch {
            if (current()) setPhase('unknown');
        }
    }

    // Group permissions by resource
    const groupedPerms: Record<string, Permission[]> = Object.create(null);
    allPermissions.forEach((p) => {
        if (!groupedPerms[p.resource]) groupedPerms[p.resource] = [];
        groupedPerms[p.resource].push(p);
    });

    if (rolesQuery.isError) {
        return <ReportReadNotice label="角色權限" error={rolesQuery.error} isError
            hasData={false} isFetching={rolesQuery.isFetching || phase === 'saving'} onRetry={() => { void readBack(); }} />;
    }
    if (rolesQuery.isPending) return <p role="status">正在讀取角色權限…</p>;

    return (
        <div className="admin-page roles-page">
            <div className="page-header">
                <div>
                    <h1 className="page-title">Roles & Permissions</h1>
                    <p className="page-subtitle">{roles.length} roles, {allPermissions.length} permissions</p>
                </div>
            </div>

            {phase === 'saving' && <p role="status">正在儲存本次權限…</p>}
            {phase === 'checking' && <p role="status">正在查回角色權限…</p>}
            {phase === 'unknown' && <div role="alert">無法確認權限異動，請先查回目前的權限組合。
                <button type="button" className="btn btn-ghost" disabled={rolesQuery.isFetching}
                    onClick={() => void readBack()}>重新查詢權限</button>
            </div>}
            {phase === 'changed' && <div role="alert">查回的權限與本次送出不同。請核對下方目前的權限組合。
                <button type="button" className="btn btn-ghost" disabled={rolesQuery.isFetching} onClick={() => {
                    pending.current = null;
                    setPhase('idle');
                }}>已核對，以目前權限繼續</button>
            </div>}
            {notice && <p role="status">{notice}</p>}
            <div className="admin-surface-grid">
                {/* Role List */}
                <div className="card role-list-card">
                    <h3 style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 12, padding: '0 8px' }}>
                        Roles
                    </h3>
                    {roles.map((role) => (
                        <button
                            type="button"
                            key={role.id}
                            aria-pressed={selectedRole?.id === role.id}
                            disabled={phase !== 'idle'}
                            style={{ width: '100%', textAlign: 'start', color: 'inherit', overflowWrap: 'anywhere' }}
                            onClick={() => { setNotice(''); setSelectedId(role.id); }}
                            className={`role-list-item ${selectedRole?.id === role.id ? 'active' : ''}`}
                        >
                            <span style={{ display: 'block', fontWeight: 500, fontSize: 14 }}>{role.name}</span>
                            <span className="text-muted text-sm" style={{ display: 'block', marginTop: 2 }}>
                                {role.permissions.length} permissions
                                {role.isSystem && <span className="role-system-label">SYSTEM</span>}
                            </span>
                        </button>
                    ))}
                </div>

                {/* Permission Matrix */}
                <div className="card" style={{ padding: 24 }}>
                    {selectedRole ? (
                        <>
                            <h3 style={{ fontSize: 18, fontWeight: 600, marginBottom: 4 }}>{selectedRole.name}</h3>
                            <p className="text-muted text-sm" style={{ marginBottom: 20 }}>
                                {selectedRole.description || 'No description'}
                                {selectedRole.isSystem && ' — System role (read-only)'}
                            </p>

                            {Object.entries(groupedPerms).map(([resource, perms]) => (
                                <div key={resource} style={{ marginBottom: 20 }}>
                                    <h4 style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 8 }}>
                                        {resource}
                                    </h4>
                                    <div className="permissions-grid">
                                        {perms.map((perm) => (
                                            <button
                                                type="button"
                                                key={perm.id}
                                                aria-pressed={isAssigned(selectedRole, perm)}
                                                disabled={locked || !editable || selectedRole.isSystem}
                                                className={`permission-chip ${isAssigned(selectedRole, perm) ? 'assigned' : ''}`}
                                                onClick={() => void togglePermission(selectedRole, perm)}
                                                style={{ minHeight: 44, overflowWrap: 'anywhere' }}
                                            >
                                                {isAssigned(selectedRole, perm) && <span aria-hidden="true">✓ </span>}
                                                {perm.action}:{perm.resource}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            ))}
                        </>
                    ) : (
                        <div style={{ textAlign: 'center', padding: 60, color: 'var(--text-muted)' }}>
                            Select a role from the list to view its permissions
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
