import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
    auditLogsResponse, createRoleSchema, createUserSchema, decodeIdentity, identityOperations, identityWire,
    listAuditLogsQuerySchema, listUsersQuerySchema, loginResponse, loginSchema, policyChangeV1, policyHistoryResponse,
    profileResponse, refreshResponse, roleIdParamSchema, updateRolePermissionsSchema, updateUserSchema, userIdParamSchema,
    userResponse, usersResponse,
} from '../kernel/v1/identity.generated';
import { changeBody } from '../modules/store-policy/repository';
import { proposalDefaults } from '../modules/store-policy/rules';

vi.mock('../platform/access/scoped-db', () => ({ withScopedTransaction: vi.fn() }));

const id = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const timestamp = '2026-12-01T00:00:00.000Z';
const person = { id, email: 'user@example.test', fullName: 'Fixture' };
const user = { ...person, status: 'active', lastLoginAt: null, createdAt: timestamp };
const profile = { ...user, permissions: ['read:reports'], roles: ['Reader'] };
const permission = { action: 'read', resource: 'reports' };
const named = { id, ...permission };
const role = { id, name: 'Reader', description: null };
const roleAccess = { ...role, permissions: [named] };
const audit = { id, action: 'LOGIN', resourceType: 'users', resourceId: id, ipAddress: null, createdAt: timestamp, user: person };
const meta = { page: 1, limit: 20, total: 1 };
const proposal = { id, kind: 'PROPOSE', revision: 1, reason: 'Fixture', actor_id: id,
    tenant_id: 'fixture', store_id: 'fixture', recorded_at: timestamp, proposal_id: null, rules: proposalDefaults };
const history = { office: 'SUPERVISOR', events: [proposal], active: null, defaults: proposalDefaults };
const dataByOperation: Record<string, unknown> = {
    loginAdminV1: { user: person, accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh' },
    refreshAdminAccessV1: { accessToken: 'synthetic-access' },
    logoutAdminV1: { message: 'Logged out successfully' },
    readAdminProfileV1: profile,
    listUsersV1: [{ ...user, roles: [{ id, name: 'Reader' }] }],
    readUserV1: { ...user, updatedAt: timestamp, roles: [{ id, name: 'Reader', permissions: [permission] }] },
    createUserV1: { ...person, status: 'active', createdAt: timestamp },
    updateUserV1: { ...person, status: 'active', updatedAt: timestamp },
    deactivateUserV1: { message: 'User deactivated successfully' },
    listRolesV1: [{ ...roleAccess, isSystem: false, createdAt: timestamp }],
    createRoleV1: { ...role, permissions: [permission] },
    replaceRolePermissionsV1: roleAccess,
    listRolePermissionsV1: [{ ...named, description: null, createdAt: timestamp, updatedAt: timestamp }],
    listAuditLogsV1: [audit],
    readCurrentTenantPlanV1: { plan: 'starter', features: ['reports:cashflow'] },
    listStockLocationsV1: [{ id, code: 'A', name: 'Synthetic' }],
    readOperatingPolicyV1: history,
    changeOperatingPolicyV1: { id, revision: 1 },
};
const sensitive = { password: 'PRIVATE', passwordHash: 'PRIVATE', totpSecret: 'PRIVATE', employeeCode: 'PRIVATE',
    failedLoginAttempts: 4, userAgent: 'PRIVATE', oldValue: 'PRIVATE', newValue: 'PRIVATE', unlistedColumn: 'PRIVATE' };

describe('Admin identity v1 transport', () => {
    it('ships a byte-identical generated kernel and accurate paths and response metadata for every route', () => {
        const source = readFileSync(resolve(__dirname, '../../../packages/contracts/src/v1/identity.ts'), 'utf8');
        const generated = readFileSync(resolve(__dirname, '../kernel/v1/identity.generated.ts'), 'utf8');
        // The backend builds standalone. Only the local dependency's generated suffix may differ.
        const dependency = "from './role-set'";
        expect(source.split(dependency)).toHaveLength(2);
        expect(generated).toBe('// Generated from packages/contracts/src/v1/identity.ts.\n'
            + source.replace(dependency, "from './role-set.generated'"));
        expect(identityOperations.map(op => op.operationId).sort()).toEqual(Object.keys(dataByOperation).sort());
        expect(identityOperations.map(op => op.method + ' ' + op.path)).toEqual([
            'post /auth/login', 'post /auth/refresh', 'post /auth/logout', 'get /auth/me',
            'get /users', 'get /users/{id}', 'post /users', 'put /users/{id}', 'delete /users/{id}',
            'get /roles', 'post /roles', 'get /roles/permissions', 'put /roles/{id}/permissions',
            'get /audit-logs', 'get /tenants/me/plan', 'get /organization/stock-locations',
            'get /organization/operating-policy', 'post /organization/operating-policy',
        ]);
        expect(identityOperations.filter(op => 'public' in op && op.public).map(op => op.path)).toEqual(['/auth/login', '/auth/refresh']);
        expect(identityOperations.filter(op => 'code' in op && op.code === 201).map(op => op.path)).toEqual(['/users', '/roles']);
        for (const op of identityOperations) {
            expect(z.toJSONSchema(op.result, { io: 'input' })).toMatchObject({ type: 'object', required: ['success','data', ...('query' in op ? ['meta'] : [])] });
            for (const value of ['body' in op && op.body, 'query' in op && op.query, 'params' in op && op.params]) {
                if (value) expect(() => z.toJSONSchema(value, { io: 'input' })).not.toThrow();
            }
        }
    });

    for (const operation of identityOperations) {
        it(operation.operationId + ' accepts exact unversioned v1, rejects ambiguity and removes unlisted fields', () => {
            const wire = { success: true, data: dataByOperation[operation.operationId], ...('query' in operation && { meta }) };
            const schema = operation.result;
            expect(schema.parse({ ...wire, ...sensitive })).toEqual(wire);
            expect(schema.safeParse({ ...wire, version: 1, schemaVersion: 1, resultVersion: 1 }).success).toBe(true);
            for (const patch of [{ success: false }, { success: undefined }, { error: { code: 'WRONG' } },
                { version: 2 }, { schemaVersion: '1' }, { resultVersion: null }, { data: null }, { data: {} }]) {
                expect(schema.safeParse({ ...wire, ...patch }).success).toBe(false);
            }
        });
    }

    it('only exposes the current token pair on login and the single token on refresh', () => {
        const accessToken = 'synthetic-access', refreshToken = 'synthetic-refresh';
        expect(identityWire(loginResponse, { accessToken, refreshToken, ...sensitive, user: { ...person, ...sensitive } }))
            .toEqual({ success: true, data: { accessToken, refreshToken, user: person } });
        expect(identityWire(refreshResponse, { accessToken, refreshToken, ...sensitive }))
            .toEqual({ success: true, data: { accessToken } });
        for (const patch of [{ refreshToken: ' ' }, { user: { ...person, version: 3 } }, { user: null }]) {
            expect(() => identityWire(loginResponse, { accessToken, refreshToken, user: person, ...patch })).toThrow();
        }
        expect(() => decodeIdentity(profileResponse, { success: true, data: { ...profile, permissions: 'PRIVATE' } }))
            .toThrow('無法確認回應內容');
    });

    it('projects nested users, role internals, audit text, dates and actor-less events', () => {
        const internal = { ...sensitive, accessToken: 'PRIVATE', refreshToken: 'PRIVATE', userRoles: ['PRIVATE'] };
        const detail = { ...user, updatedAt: timestamp, roles: [{ id, name: 'Reader', permissions: [permission] }] };
        expect(identityWire(userResponse, { ...detail, ...internal, createdAt: new Date(timestamp), roles: [
            { ...detail.roles[0], ...internal, permissions: [{ ...permission, ...internal }] },
        ] }).data).toEqual(detail);
        const rows = [{ ...audit, ...internal, user: { ...person, ...internal } }, { ...audit, id: other, user: null }];
        expect(identityWire(auditLogsResponse, rows, { ...meta, total: 2, ...internal }))
            .toEqual({ success: true, data: [audit, { ...audit, id: other, user: null }], meta: { ...meta, total: 2 } });
        expect(() => identityWire(usersResponse, [{ ...user, roles: [] }])).toThrow();
        expect(() => identityWire(usersResponse, [{ ...user, roles: [], status: 'unrecognized' }], meta)).toThrow();
        expect(() => identityWire(auditLogsResponse, [{ ...audit, createdAt: '2026-02-30T00:00:00Z' }], meta)).toThrow();
        expect(() => identityWire(auditLogsResponse, [audit, audit], { ...meta, limit: 1 })).toThrow();
    });

    it('preserves request limits, strips authority injection and refuses repeated query parameters and unknown versions', () => {
        expect(loginSchema.parse({ email: person.email, password: '123456', tenantId: 'elsewhere' }))
            .toEqual({ email: person.email, password: '123456' });
        expect(loginSchema.safeParse({ email: person.email, password: '12345' }).success).toBe(false);
        expect(createUserSchema.safeParse({ ...person, password: '1234567' }).success).toBe(false);
        expect(createUserSchema.parse({ ...person, password: '12345678', ...{ tenantId: 'ignored', employeeCode: 'ignored' } }))
            .toEqual({ email: person.email, fullName: person.fullName, password: '12345678' });
        expect(updateUserSchema.parse({ fullName: 'New', passwordHash: 'PRIVATE', plan: 'pro' })).toEqual({ fullName: 'New' });
        expect(updateUserSchema.safeParse({ status: 'other' }).success).toBe(false);
        const newUser = { email: person.email, fullName: person.fullName, password: 'synthetic-password' };
        expect(createUserSchema.safeParse({ ...newUser, roleIds: [id, id] }).success).toBe(false);
        expect(updateUserSchema.safeParse({ roleIds: [other, id, other] }).success).toBe(false);
        expect(createUserSchema.parse({ ...newUser, roleIds: [other, id] }).roleIds).toEqual([other, id]);
        expect(updateUserSchema.parse({ roleIds: [] })).toEqual({ roleIds: [] });
        expect(updateUserSchema.parse({})).not.toHaveProperty('roleIds');
        expect(createRoleSchema.parse({ name: 'operator', isSystem: true })).toEqual({ name: 'OPERATOR' });
        expect(updateRolePermissionsSchema.safeParse({ permissionIds: [id], resultVersion: 2 }).success).toBe(false);
        for (const params of [userIdParamSchema, roleIdParamSchema]) expect(params.safeParse({ id: 'bad' }).success).toBe(false);
        for (const query of [listUsersQuerySchema, listAuditLogsQuerySchema]) {
            expect(query.parse({})).toEqual({ page: 1, limit: 20 });
            expect(query.parse({ page: '2', limit: '100' })).toEqual({ page: 2, limit: 100 });
            for (const fields of [{ page: ['1','2'] }, { limit: '101' }, { limit: '0' }, { page: '1.2' },
                { page: '2147483647', limit: '2' }, { schemaVersion: '2' }]) {
                expect(query.safeParse(fields).success).toBe(false);
            }
        }
    });


    it('rejects a partial store journal or an active proposal not proved by the same history', () => {
        const activated = { ...proposal, id: other, kind: 'ACTIVATE', revision: 2, rules: null, proposal_id: proposal.id };
        const active = { id: proposal.id, rules: proposal.rules };
        const valid = { ...history, active, events: [activated, proposal] };
        const revoked = { ...activated, id: '00000000-2222-4444-8666-000000000003', kind: 'REVOKE', revision: 3 };
        const read = (value: unknown) => identityWire(policyHistoryResponse, value);
        expect(read(valid).data.active).toEqual(active);
        expect(read({ ...history, events: [revoked, ...valid.events] }).data.active).toBeNull();
        for (const data of [
            { ...valid, active: null }, { ...history, active }, { ...valid, events: [activated] },
            { ...history, events: [{ ...revoked, revision: 2 }, proposal] },
            { ...valid, events: [{ ...activated, revision: 3 }, proposal] },
            { ...valid, events: [{ ...activated, id: proposal.id }, proposal] },
            { ...valid, events: [{ ...activated, tenant_id: 'other' }, proposal] },
            { ...valid, events: [{ ...activated, store_id: 'other' }, proposal] },
            { ...valid, events: [{ ...activated, proposal_id: other }, proposal] },
            { ...valid, events: [revoked, ...valid.events] },
            { ...valid, active: { ...active, id: other } },
            { ...valid, active: { ...active, rules: { ...active.rules, refund: {
                ...active.rules.refund, partial: !active.rules.refund.partial,
            } } } },
        ]) expect(() => read(data)).toThrow();
    });

    it('mirrors the existing policy request grammar without changing defaults or authorization', () => {
        const fields = { id, expectedRevision: 0, reason: '  Fixture  ' };
        const proposals = [{ ...fields, kind: 'PROPOSE', rules: proposalDefaults },
            { ...fields, kind: 'ACTIVATE', proposalId: other }, { ...fields, kind: 'REVOKE', proposalId: other }];
        for (const body of proposals) {
            expect(policyChangeV1.parse(body)).toEqual(changeBody.parse(body));
            for (const patch of [{ actorId: id }, { reason: ' ' }, { expectedRevision: -1 }, { kind: 'UNSUPPORTED' }]) {
                expect(changeBody.safeParse({ ...body, ...patch }).success).toBe(false);
                expect(policyChangeV1.safeParse({ ...body, ...patch }).success).toBe(false);
            }
        }
        for (const refund of [{ windowDays: 366 }, { tender: 'MIXED' }, { authority: 'ANONYMOUS' }]) {
            const body = { ...proposals[0], rules: { ...proposalDefaults, refund: { ...proposalDefaults.refund, ...refund } } };
            expect(changeBody.safeParse(body).success).toBe(false);
            expect(policyChangeV1.safeParse(body).success).toBe(false);
        }
        expect(() => identityWire(policyHistoryResponse, { ...history, events: [proposal, proposal] })).toThrow();
        expect(() => identityWire(policyHistoryResponse, { ...history, events: [{ ...proposal, rules: null }] })).toThrow();
    });
});
