import { useLayoutEffect, useRef, useState } from 'react';
import { identityApi, RoleVersionUnconfirmed } from '../api/identity';
import { currentAuthGeneration } from '../api/authSession';
import ReportReadNotice from '../components/ReportReadNotice';
import { useAuth } from '../hooks/authContext';
import { useGuardedRead } from '../hooks/useGuardedRead';
import { useReaderSession } from '../hooks/useReaderSession';

type Role = Awaited<ReturnType<typeof identityApi.roles>>[number];
type Permission = Role['permissions'][number];
type Replacement = {
    roleId: string;
    permissionIds: string[];
    outcome: 'unknown' | 'matched' | 'conflict';
};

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
    const [writeBlock, setWriteBlock] = useState('');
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
            const [{ roles, versions }, permissions] = await Promise.all([identityApi.roleSnapshot(signal), identityApi.permissions(signal)]);
            const byId = new Map(permissions.map(p => [p.id, p]));
            if (byId.size !== permissions.length || new Set(roles.map(role => role.id)).size !== roles.length
                || roles.some(role => new Set(role.permissions.map(p => p.id)).size !== role.permissions.length
                    || role.permissions.some(p => {
                        const known = byId.get(p.id);
                        return !known || p.action !== known.action || p.resource !== known.resource;
                    }))) throw new Error('角色權限與清單不一致');
            return { roles, permissions, versions };
        },
    });

    const rolesData = rolesQuery.data;
    const roles = rolesData?.roles || [];
    const selectedRole = roles.find(role => role.id === selectedId);
    const allPermissions = rolesData?.permissions || [];
    const locked = phase !== 'idle' || rolesQuery.isFetching || !rolesData?.versions || !!writeBlock;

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
        } else if (intent.outcome === 'matched' && row.permissions.length === intent.permissionIds.length
            && row.permissions.map(p => p.id).sort().every((id, i) => id === intent.permissionIds[i])) {
            setNotice('已核對原版本。查回的目前權限與本次送出的組合一致。');
        } else {
            setNotice(intent.outcome === 'conflict'
                ? '權限版本衝突，已重新查回。請核對目前的權限再決定是否另作修改。'
                : intent.outcome === 'unknown'
                    ? '已查回目前權限，仍無法確認本次修改是否生效。請核對後再繼續。'
                    : '查回的權限與本次送出不同。請核對下方目前的權限組合。');
            setPhase('changed');
            return;
        }
        pending.current = null;
        setPhase('idle');
    }

    async function togglePermission(role: Role, perm: Permission) {
        // The endpoint replaces the entire set. Never base a second click
        // on the snapshot from before the previous write.
        const ifMatch = rolesData?.versions?.get(role.id);
        if (!current() || !editable || !ifMatch || role.isSystem || locked || pending.current) return;
        const ids = role.permissions.map(p => p.id);
        const permissionIds = (ids.includes(perm.id) ? ids.filter(id => id !== perm.id) : [...ids, perm.id]).sort();
        const intent: Replacement = { roleId: role.id, permissionIds, outcome: 'unknown' };
        pending.current = intent;
        setPhase('saving');
        setNotice('');
        try {
            await identityApi.replacePermissions(role.id, permissionIds, ifMatch);
            if (!current() || pending.current !== intent) return;
            intent.outcome = 'matched';
            await readBack();
        } catch (error) {
            if (!current() || pending.current !== intent) return;
            const status = (error as { response?: { status?: number } } | null)?.response?.status;
            if (status === 409 || status === 412) {
                intent.outcome = 'conflict';
                await readBack();
                return;
            }
            if (status === 401 || status === 403) {
                setWriteBlock('伺服器未允許此操作。請查回目前權限，重新確認登入與編輯資格。');
            } else if (error instanceof RoleVersionUnconfirmed || status === 400 || status === 405 || status === 428 || status === 501) {
                setWriteBlock('伺服器未確認原版本比對，本頁已停止編輯。請查回目前權限並確認服務版本。');
            }
            setPhase('unknown');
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

            {editable && <p className="text-muted text-sm">{writeBlock || (!rolesData?.versions
                ? '未確認服務或瀏覽器支援權限版本比對，目前僅能檢視。'
                : '儲存前會核對原權限組合。舊版工具仍可直接修改，查回只反映當時的權限。')}</p>}
            {phase === 'saving' && <p role="status">正在儲存本次權限…</p>}
            {phase === 'checking' && <p role="status">正在查回角色權限…</p>}
            {phase === 'unknown' && <div role="alert">無法確認權限異動，請先查回目前的權限組合。
                <button type="button" className="btn btn-ghost" disabled={rolesQuery.isFetching}
                    onClick={() => void readBack()}>重新查詢權限</button>
            </div>}
            {phase === 'changed' && <div role="alert">{notice}
                <button type="button" className="btn btn-ghost" disabled={rolesQuery.isFetching} onClick={() => {
                    pending.current = null;
                    setNotice('');
                    setPhase('idle');
                }}>已核對，以目前權限繼續</button>
            </div>}
            {notice && phase !== 'changed' && <p role="status">{notice}</p>}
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
