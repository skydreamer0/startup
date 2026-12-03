// Synthetic persistence for route tests. Production code still verifies the
// token, resolves the active actor, loads scoped live grants and checks RBAC.
import { vi } from 'vitest';

interface FixtureActor {
  id: string;
  tenantId: string;
  grants: string[];
}

export function mockAccessDatabase(actors: FixtureActor[]) {
  type Filter = { id?: string; userId?: string; tenantId?: string; storeId?: string; status?: string };
  const byScope = (where: Filter) => actors.find(a => a.tenantId === where.tenantId && a.tenantId === where.storeId && a.id === where.userId);
  const tx = {
    $queryRaw: vi.fn(async () => []),
    storeMembership: { findFirst: vi.fn(async ({ where }: { where: Filter }) => byScope(where) ? { id: where.userId } : null) },
    store: { findFirst: vi.fn(async ({ where }: { where: Filter }) =>
      actors.some(a => a.tenantId === where.id && a.tenantId === where.tenantId) ? { id: where.id } : null) },
    user: { findFirst: vi.fn(async ({ where }: { where: Filter }) => {
      const actor = actors.find(a => a.id === where.id && a.tenantId === where.tenantId && where.status === 'active');
      if (!actor) return null;
      const rolePermissions = actor.grants.map(grant => {
        const [action, resource] = grant.split(':');
        return { permission: { action, resource } };
      });
      return { id: actor.id, email: 'synthetic@example.test', tenant: { plan: 'free' }, userRoles: [{ role: { rolePermissions } }] };
    }) },
  };
  return {
    user: { findFirst: vi.fn(async ({ where }: { where: Filter }) => {
      const actor = actors.find(a => a.id === where.id && where.status === 'active');
      return actor ? { id: actor.id, tenantId: actor.tenantId } : null;
    }) },
    $transaction: vi.fn(async (read: (client: typeof tx) => Promise<unknown>) => read(tx)),
  };
}
