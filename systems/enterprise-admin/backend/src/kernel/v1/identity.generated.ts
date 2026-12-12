// Generated from packages/contracts/src/v1/identity.ts.
import { z } from 'zod';
import { roleSetHeaders, roleSetPattern } from './role-set.generated';

// V1 predates explicit version markers. If a sender provides one it must
// identify this contract. Additive columns never become public by spreading.
const v1 = {
    schemaVersion: z.literal(1).optional(),
    version: z.literal(1).optional(),
    resultVersion: z.literal(1).optional(),
    payloadVersion: z.literal(1).optional(),
};
const queryV1 = {
    schemaVersion: z.literal('1').optional(), version: z.literal('1').optional(), resultVersion: z.literal('1').optional(), payloadVersion: z.literal('1').optional(),
};
const id = z.string().min(1).regex(/\S/);
const status = z.enum(['active', 'suspended', 'pending_verification']);
const instant = z.iso.datetime({ offset: true });
const token = z.string().regex(/^\S+$/);
const roleSetVersion = z.string().regex(roleSetPattern);
const permission = z.object({ ...v1, action: id, resource: id });
const identifiedPermission = permission.extend({ id });
const role = z.object({ ...v1, id, name: id });
const person = z.object({ ...v1, id, email: id, fullName: z.string() });
const profile = person.extend({ status, createdAt: instant, lastLoginAt: instant.nullable() });
const page = z.coerce.number().int().positive().max(2_147_483_647).default(1);
const limit = z.coerce.number().int().positive().max(100).default(20);
const meta = z.object({ ...v1, page: z.int().positive(), limit: z.int().positive().max(100), total: z.int().nonnegative() });
const safeOffset = (q: { page: number; limit: number }) => (q.page - 1) * q.limit <= 2_147_483_647;
function success<T extends z.ZodType>(data: T) {
    return z.object({ ...v1, success: z.literal(true), data, error: z.null().optional() });
}
function paginated<T extends z.ZodType>(item: T) {
    return success(z.array(item).max(100)).extend({ meta }).refine(row => row.data.length <= row.meta.limit);
}

// Existing request validation strips unknown fields. Explicit credentials
// belong only to login and refresh. The operator policy remains strict.
export const loginSchema = z.object({
    ...v1,
    email: z.string().email('Invalid email format'),
    password: z.string().min(6, 'Password must be at least 6 characters'),
});
export const refreshSchema = z.object({ ...v1, refreshToken: z.string().min(1, 'Refresh token is required') });
const roleSelection = z.array(z.string().uuid())
    .refine(ids => new Set(ids).size === ids.length, 'Select each role only once');
export const createUserSchema = z.object({
    ...v1,
    email: z.string().email('Invalid email format'),
    password: z.string().min(8, 'Password must be at least 8 characters'),
    fullName: z.string().min(1, 'Full name is required').max(100),
    roleIds: roleSelection.optional(),
});
export const updateUserSchema = z.object({
    ...v1,
    email: z.string().email().optional(),
    fullName: z.string().min(1).max(100).optional(),
    status: status.optional(),
    roleIds: roleSelection.optional(),
});
export const userIdParamSchema = z.object({ id: z.string().uuid('Invalid user ID format') });
export const listUsersQuerySchema = z.object({
    ...queryV1, page, limit, search: z.string().optional(), status: status.optional(),
}).refine(safeOffset);
export const createRoleSchema = z.object({
    ...v1,
    name: z.string().min(1).max(50).toUpperCase(),
    description: z.string().max(255).optional(),
    permissionIds: z.array(z.string().uuid()).optional(),
});
export const roleIdParamSchema = z.object({ id: z.string().uuid('Invalid role ID format') });
export const updateRolePermissionsSchema = z.object({ ...v1, permissionIds: z.array(z.string().uuid()) });

// New editors must send a shape an older validator rejects before a write.
// Legacy clients still use the original required permissionIds array.
export const updateRolePermissionsRequest = z.union([
    updateRolePermissionsSchema.extend({ roleSet: z.never().optional() }),
    z.strictObject({
        ...v1,
        roleSet: z.strictObject({ permissionIds: updateRolePermissionsSchema.shape.permissionIds, version: roleSetVersion }),
    }),
]);
export const listAuditLogsQuerySchema = z.object({
    ...queryV1, page, limit, userId: z.string().uuid().optional(), action: z.string().optional(), resourceType: z.string().optional(),
}).refine(safeOffset);

export const loginResponse = success(z.object({ ...v1, accessToken: token, refreshToken: token, user: person }));
export const refreshResponse = success(z.object({ ...v1, accessToken: token }));
export const logoutResponse = success(z.object({ ...v1, message: z.literal('Logged out successfully') }));
export const profileResponse = success(profile.extend({ roles: z.array(id), permissions: z.array(id) }));
export const usersResponse = paginated(profile.extend({ roles: z.array(role) }));
export const userResponse = success(profile.extend({
    updatedAt: instant, roles: z.array(role.extend({ permissions: z.array(permission) })),
}));
export const userCreatedResponse = success(person.extend({ status, createdAt: instant }));
export const userUpdatedResponse = success(person.extend({ status, updatedAt: instant }));
export const userDeletedResponse = success(z.object({ ...v1, message: z.literal('User deactivated successfully') }));

const roleInfo = role.extend({ description: z.string().nullable() });
const roleAccess = roleInfo.extend({ permissions: z.array(identifiedPermission) });
export const rolesResponse = success(z.array(roleAccess.extend({ isSystem: z.boolean(), createdAt: instant })));
// Creation has never returned permission IDs. A replacement does.
export const roleCreatedResponse = success(roleInfo.extend({ permissions: z.array(permission) }));
export const roleUpdatedResponse = success(roleAccess);
export const permissionsResponse = success(z.array(identifiedPermission.extend({
    description: z.string().nullable(), createdAt: instant, updatedAt: instant,
})));
export const auditLogsResponse = paginated(z.object({
    ...v1, id, action: id, resourceType: id, resourceId: z.string().nullable(),
    ipAddress: z.string().nullable(), createdAt: instant, user: person.nullable(),
}));
export const tenantPlanResponse = success(z.object({
    ...v1, plan: z.enum(['free', 'starter', 'pro']), features: z.array(id),
}));
export const stockLocationsResponse = success(z.array(z.object({ ...v1, id, code: id, name: id })));

// Wire description only. Store policy authority, role checks, defaults and
// activation logic remain in the existing store-policy module.
export const policyRulesV1 = z.strictObject({
    schema: z.literal(1),
    refund: z.strictObject({
        windowDays: z.int().min(1).max(365), afterWindow: z.enum(['DENY', 'OWNER_WITH_REASON']),
        partial: z.boolean(), authority: z.literal('SUPERVISOR'), tender: z.literal('SINGLE_ORIGINAL'),
        physicalReturn: z.literal('SEPARATE'),
    }),
    closing: z.strictObject({
        timeZone: z.literal('Asia/Taipei'), cutoff: z.literal('00:00'), overnight: z.literal(false),
        requireReconciliation: z.literal(true), authority: z.literal('SUPERVISOR'), correction: z.literal('OWNER_APPEND_ONLY'),
    }),
    returns: z.strictObject({ destination: z.literal('QUARANTINE'), release: z.literal(false) }),
});
const intent = {
    id: z.uuid(), expectedRevision: z.int().nonnegative().max(2_147_483_646),
    reason: z.string().trim().min(1).max(300),
};
export const policyChangeV1 = z.discriminatedUnion('kind', [
    z.strictObject({ ...intent, kind: z.literal('PROPOSE'), rules: policyRulesV1 }),
    z.strictObject({ ...intent, kind: z.literal('ACTIVATE'), proposalId: z.uuid() }),
    z.strictObject({ ...intent, kind: z.literal('REVOKE'), proposalId: z.uuid() }),
]);
const event = {
    ...v1, id: z.uuid(), revision: z.int().positive(), tenant_id: id, store_id: id,
    actor_id: id, reason: z.string().min(1), recorded_at: instant,
};
const policyEvent = z.discriminatedUnion('kind', [
    z.object({ ...event, kind: z.literal('PROPOSE'), proposal_id: z.null(), rules: policyRulesV1 }),
    z.object({ ...event, kind: z.literal('ACTIVATE'), proposal_id: z.uuid(), rules: z.null() }),
    z.object({ ...event, kind: z.literal('REVOKE'), proposal_id: z.uuid(), rules: z.null() }),
]);
export const policyHistoryResponse = success(z.object({
    ...v1, office: z.enum(['OWNER', 'SUPERVISOR']), defaults: policyRulesV1,
    active: z.object({ ...v1, id: z.uuid(), rules: policyRulesV1 }).nullable(),
    events: z.array(policyEvent),
}).refine(({ active, events }) => {
    // The existing endpoint is an unpaged append-only journal. A valid
    // prefix starts at 1. Only the immediately preceding proposal can be
    // activated and only the active proposal can subsequently be revoked.
    let proposal: (typeof events)[number] | undefined;
    const ids = new Set<string>();
    for (let i = events.length - 1; i >= 0; i--) {
        const row = events[i];
        if (row.revision !== events.length - i || ids.has(row.id)
            || row.tenant_id !== events[0].tenant_id || row.store_id !== events[0].store_id) return false;
        ids.add(row.id);
        if (row.kind === 'ACTIVATE') {
            const source = events[i + 1];
            if (source?.kind !== 'PROPOSE' || source.id !== row.proposal_id) return false;
            proposal = source;
        } else if (row.kind === 'REVOKE') {
            if (proposal?.id !== row.proposal_id) return false;
            proposal = undefined;
        }
    }
    return proposal === undefined ? active === null : active?.id === proposal.id
        && JSON.stringify(active.rules) === JSON.stringify(proposal.rules);
}));
export const policyChangedResponse = success(z.object({ ...v1, id: z.uuid(), revision: z.int().positive() }));

export type LoginInput = z.infer<typeof loginSchema>;
export type RefreshInput = z.infer<typeof refreshSchema>;
export type CreateUserInput = z.infer<typeof createUserSchema>;
export type UpdateUserInput = z.infer<typeof updateUserSchema>;
export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;
export type CreateRoleInput = z.infer<typeof createRoleSchema>;
export type UpdateRolePermissionsInput = z.infer<typeof updateRolePermissionsSchema>;
export type ListAuditLogsQuery = z.infer<typeof listAuditLogsQuerySchema>;
export type PolicyHistory = z.infer<typeof policyHistoryResponse>['data'];
export type AdminProfile = z.infer<typeof profileResponse>['data'];
export type CurrentPlan = z.infer<typeof tenantPlanResponse>['data'];

export class IdentityContractError extends Error {
    constructor() { super('無法確認回應內容，請重新讀取原資料。'); }
}

// Never forward validation diagnostics containing credentials or private rows.
export function decodeIdentity<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new IdentityContractError();
    return parsed.data;
}

// A 202 or another 2xx response is not a completed write or a login.
export function identityPayloadV1(response: { status: number; data: unknown }, expected: 200 | 201 = 200): unknown {
    if (!response || response.status !== expected) throw new IdentityContractError();
    return response.data;
}

export function readAdminLoginV1(raw: unknown, email: string) {
    const { data } = decodeIdentity(loginResponse, raw);
    if (data.user.email !== email) throw new IdentityContractError();
    return data;
}

// The former Express JSON serializer emits UTC strings for JS dates.
// Validate that exact representation and return only the declared fields.
export function identityWire<T extends z.ZodType>(schema: T, data: unknown, pagination?: unknown): z.output<T> {
    const wire = JSON.stringify({ success: true, data, meta: pagination });
    return decodeIdentity(schema, JSON.parse(wire));
}

export const identityOperations = [
    { method: 'post', path: '/auth/login', operationId: 'loginAdminV1', public: true,
        description: '以既有密碼登入，取得登入者摘要和本次憑證。', body: loginSchema, result: loginResponse },
    { method: 'post', path: '/auth/refresh', operationId: 'refreshAdminAccessV1', public: true,
        description: '以既有更新憑證取得存取憑證。', body: refreshSchema, result: refreshResponse },
    { method: 'post', path: '/auth/logout', operationId: 'logoutAdminV1',
        description: '記錄已驗證登入者的登出。', result: logoutResponse },
    { method: 'get', path: '/auth/me', operationId: 'readAdminProfileV1',
        description: '取得目前登入者的角色和權限。', result: profileResponse },
    { method: 'get', path: '/users', operationId: 'listUsersV1',
        description: '依建立時間降序、識別碼升序分頁，單頁至多 100 筆。', query: listUsersQuerySchema, result: usersResponse },
    { method: 'get', path: '/users/{id}', operationId: 'readUserV1',
        description: '查閱單一使用者及其角色權限。', params: userIdParamSchema, result: userResponse },
    { method: 'post', path: '/users', operationId: 'createUserV1', code: 201,
        description: '新增管理使用者。', body: createUserSchema, result: userCreatedResponse },
    { method: 'put', path: '/users/{id}', operationId: 'updateUserV1',
        description: '更新使用者資料及指定的角色。', params: userIdParamSchema, body: updateUserSchema, result: userUpdatedResponse },
    { method: 'delete', path: '/users/{id}', operationId: 'deactivateUserV1',
        description: '停用指定的使用者。', params: userIdParamSchema, result: userDeletedResponse },
    { method: 'get', path: '/roles', operationId: 'listRolesV1',
        description: '依建立時間與識別碼升序列出角色及權限。缺少版本協商標頭時，新管理頁只供查閱。',
        responseHeaders: z.object({ [roleSetHeaders.support]: z.literal(roleSetHeaders.version) }), result: rolesResponse },
    { method: 'post', path: '/roles', operationId: 'createRoleV1', code: 201,
        description: '新增自訂角色，回覆已指派的動作與資源。', body: createRoleSchema, result: roleCreatedResponse },
    { method: 'get', path: '/roles/permissions', operationId: 'listRolePermissionsV1',
        description: '依資源與動作列出權限定義。', result: permissionsResponse },
    { method: 'put', path: '/roles/{id}/permissions', operationId: 'replaceRolePermissionsV1',
        description: '替換角色權限。新版須將原強標記同時放入 roleSet.version 及 If-Match，成功時回傳原標記。舊版必須在寫入前拒絕新格式。格式錯誤回 400，集合已變更回 412，皆不得自動重送。保留無條件的舊呼叫。',
        headers: z.object({ [roleSetHeaders.condition]: roleSetVersion.optional() }),
        responseHeaders: z.object({ [roleSetHeaders.matched]: roleSetVersion.optional() }), errorStatuses: [400, 412],
        params: roleIdParamSchema, body: updateRolePermissionsRequest, result: roleUpdatedResponse },
    { method: 'get', path: '/audit-logs', operationId: 'listAuditLogsV1',
        description: '依建立時間降序、識別碼升序查詢稽核摘要，不含異動原文。', query: listAuditLogsQuerySchema, result: auditLogsResponse },
    { method: 'get', path: '/tenants/me/plan', operationId: 'readCurrentTenantPlanV1',
        description: '查詢當前租戶的方案與功能。', result: tenantPlanResponse },
    { method: 'get', path: '/organization/stock-locations', operationId: 'listStockLocationsV1',
        description: '列出本店未封存的庫位。', result: stockLocationsResponse },
    { method: 'get', path: '/organization/operating-policy', operationId: 'readOperatingPolicyV1',
        description: '由已委任人員查閱政策歷史、提案預設值和現行版本。', result: policyHistoryResponse },
    { method: 'post', path: '/organization/operating-policy', operationId: 'changeOperatingPolicyV1',
        description: '依既有職責、命令識別碼及預期版本提案、核准或撤銷。', body: policyChangeV1, result: policyChangedResponse },
] as const;
