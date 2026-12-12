import { once } from './confirmed';
import {
    isRoleSetTag, roleSetHeaders, roleSetInput, roleSetTag,
} from '../../../packages/contracts/src/v1/role-set';
import {
    changeOperatingPolicyV1, createRoleV1, createUserV1, deactivateUserV1, listAuditLogsV1,
    listRolePermissionsV1, listRolesV1, listStockLocationsV1, listUsersV1, loginAdminV1, logoutAdminV1,
    readAdminProfileV1, readCurrentTenantPlanV1, readOperatingPolicyV1, readUserV1,
    replaceRolePermissionsV1, updateUserV1,
} from './contract-client.generated';
import {
    IdentityContractError, auditLogsResponse, createRoleSchema, createUserSchema, decodeIdentity, identityPayloadV1,
    listAuditLogsQuerySchema, listUsersQuerySchema, loginSchema, logoutResponse, permissionsResponse, readAdminLoginV1,
    policyChangedResponse, policyChangeV1, policyHistoryResponse, profileResponse, roleCreatedResponse, roleIdParamSchema,
    rolesResponse, roleUpdatedResponse, stockLocationsResponse, tenantPlanResponse, updateRolePermissionsRequest, updateRolePermissionsSchema,
    updateUserSchema, userCreatedResponse, userDeletedResponse, userIdParamSchema, userResponse, usersResponse,
    userUpdatedResponse,
} from '../../../packages/contracts/src/v1/identity';

export { IdentityContractError };
export type { AdminProfile, CurrentPlan, PolicyHistory } from '../../../packages/contracts/src/v1/identity';

export class RoleVersionUnconfirmed extends IdentityContractError {}

function roleHeader(headers: unknown, name: string) {
    if (!headers || typeof headers !== 'object') return undefined;
    const fields = Object.entries(headers).filter(([key]) => key.toLowerCase() === name.toLowerCase());
    return fields.length === 1 && typeof fields[0][1] === 'string' ? fields[0][1] : undefined;
}

async function snapshotVersions(roles: { id: string; permissions: { id: string }[] }[], headers: unknown) {
    if (roleHeader(headers, roleSetHeaders.support) !== roleSetHeaders.version || !globalThis.crypto?.subtle) return null;
    try {
        const entries = await Promise.all(roles.map(async role => {
            const wire = roleSetInput(role.id, role.permissions.map(p => p.id));
            const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(wire));
            const hex = Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
            return [role.id, roleSetTag(hex)] as const;
        }));
        return new Map(entries);
    } catch {
        // Keep the read available. Never offer an unconditional fallback write.
        return null;
    }
}

function samePage<T extends { meta: { page: number; limit: number } }>(
    result: T, request: { page: number; limit: number },
): T {
    if (result.meta.page !== request.page || result.meta.limit !== request.limit) throw new IdentityContractError();
    return result;
}

// Use the existing client so identity generation, cancellation and the single
// refresh attempt keep their current semantics. No new retry or token storage.
export const identityApi = {
    async login(email: string, password: string, signal: AbortSignal) {
        const body = decodeIdentity(loginSchema, { email, password });
        const response = await loginAdminV1(body, { signal });
        return readAdminLoginV1(identityPayloadV1(response), email);
    },
    async profile(signal: AbortSignal, expected?: { id: string; email: string }) {
        const response = await readAdminProfileV1({ signal });
        const { data } = decodeIdentity(profileResponse, identityPayloadV1(response));
        // Match the existing middleware's active-account rule even if the
        // account changed between authorization and the profile read.
        if (data.status !== 'active' || (expected && (expected.id !== data.id || expected.email !== data.email))) {
            throw new IdentityContractError();
        }
        return data;
    },
    async logout() {
        const response = await logoutAdminV1(undefined);
        return decodeIdentity(logoutResponse, identityPayloadV1(response)).data;
    },
    async plan() {
        const response = await readCurrentTenantPlanV1();
        return decodeIdentity(tenantPlanResponse, identityPayloadV1(response)).data;
    },
    async users(query: { page?: number; limit?: number; search?: string; status?: string } = {}, signal?: AbortSignal) {
        const params = decodeIdentity(listUsersQuerySchema, query);
        const response = await listUsersV1({ params, signal });
        return samePage(decodeIdentity(usersResponse, identityPayloadV1(response)), params);
    },
    async user(id: string) {
        const params = decodeIdentity(userIdParamSchema, { id });
        const response = await readUserV1(params);
        const { data } = decodeIdentity(userResponse, identityPayloadV1(response));
        if (data.id !== id) throw new IdentityContractError();
        return data;
    },
    async createUser(input: { email: string; password: string; fullName: string; roleIds?: string[] }) {
        const body = decodeIdentity(createUserSchema, input);
        const response = await createUserV1(body);
        const { data } = decodeIdentity(userCreatedResponse, identityPayloadV1(response, 201));
        if (data.email !== body.email || data.fullName !== body.fullName) throw new IdentityContractError();
        return data;
    },
    async updateUser(id: string, input: { email?: string; fullName?: string; status?: string; roleIds?: string[] }) {
        const params = decodeIdentity(userIdParamSchema, { id });
        const body = decodeIdentity(updateUserSchema, input);
        const response = await updateUserV1(params, body);
        const { data } = decodeIdentity(userUpdatedResponse, identityPayloadV1(response));
        if (data.id !== id || (body.email !== undefined && data.email !== body.email)
            || (body.fullName !== undefined && data.fullName !== body.fullName)
            || (body.status !== undefined && data.status !== body.status)) throw new IdentityContractError();
        return data;
    },
    async deleteUser(id: string) {
        const params = decodeIdentity(userIdParamSchema, { id });
        const response = await deactivateUserV1(params);
        return decodeIdentity(userDeletedResponse, identityPayloadV1(response)).data;
    },
    async roles(signal?: AbortSignal) {
        const response = await listRolesV1({ signal });
        return decodeIdentity(rolesResponse, identityPayloadV1(response)).data;
    },
    async roleSnapshot(signal?: AbortSignal) {
        const response = await listRolesV1({ signal, headers: { 'Cache-Control': 'no-store' } });
        const roles = decodeIdentity(rolesResponse, identityPayloadV1(response)).data;
        return { roles, versions: await snapshotVersions(roles, response.headers) };
    },
    async permissions(signal?: AbortSignal) {
        const response = await listRolePermissionsV1({ signal });
        return decodeIdentity(permissionsResponse, identityPayloadV1(response)).data;
    },
    async createRole(input: { name: string; description?: string; permissionIds?: string[] }) {
        const body = decodeIdentity(createRoleSchema, input);
        const response = await createRoleV1(body);
        const { data } = decodeIdentity(roleCreatedResponse, identityPayloadV1(response, 201));
        if (data.name !== body.name || data.permissions.length !== (body.permissionIds?.length ?? 0)) {
            throw new IdentityContractError();
        }
        return data;
    },
    async replacePermissions(id: string, permissionIds: string[], ifMatch?: string) {
        const params = decodeIdentity(roleIdParamSchema, { id });
        const body = decodeIdentity(updateRolePermissionsSchema, { permissionIds });
        if (ifMatch !== undefined && !isRoleSetTag(ifMatch)) throw new IdentityContractError();
        // Legacy servers require a top-level permissionIds. A conditional edit
        // omits it so even a lost header cannot silently replace the whole set.
        const request = ifMatch === undefined ? body : decodeIdentity(updateRolePermissionsRequest, {
            roleSet: { permissionIds: body.permissionIds, version: ifMatch },
        });
        const response = await replaceRolePermissionsV1(params, request, ifMatch === undefined
            ? once : { ...once, headers: { [roleSetHeaders.condition]: ifMatch } });
        const { data } = decodeIdentity(roleUpdatedResponse, identityPayloadV1(response));
        if (ifMatch !== undefined && roleHeader(response.headers, roleSetHeaders.matched) !== ifMatch) {
            throw new RoleVersionUnconfirmed();
        }
        const actual = data.permissions.map(row => row.id).sort();
        if (data.id !== id || actual.length !== body.permissionIds.length
            || [...body.permissionIds].sort().some((key, i) => key !== actual[i])) throw new IdentityContractError();
        return data;
    },
    async auditLogs(query: { page?: number; limit?: number; userId?: string; action?: string; resourceType?: string } = {}, signal?: AbortSignal) {
        const params = decodeIdentity(listAuditLogsQuerySchema, query);
        const response = await listAuditLogsV1({ params, signal });
        return samePage(decodeIdentity(auditLogsResponse, identityPayloadV1(response)), params);
    },
    async stockLocations(signal?: AbortSignal) {
        const response = await listStockLocationsV1({ signal });
        return decodeIdentity(stockLocationsResponse, identityPayloadV1(response)).data;
    },
    async policyHistory(signal: AbortSignal) {
        const response = await readOperatingPolicyV1({ signal, timeout: 10000 });
        return decodeIdentity(policyHistoryResponse, identityPayloadV1(response)).data;
    },
    async changePolicy(input: unknown) {
        const body = decodeIdentity(policyChangeV1, input);
        const response = await changeOperatingPolicyV1(body, once);
        const { data } = decodeIdentity(policyChangedResponse, identityPayloadV1(response));
        if (data.id !== body.id || data.revision !== body.expectedRevision + 1) throw new IdentityContractError();
        return data;
    },
};
