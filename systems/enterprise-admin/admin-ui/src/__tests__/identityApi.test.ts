import { beforeEach, describe, expect, it, vi } from 'vitest';
import { identityApi, IdentityContractError } from '../api/identity';

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock('../api/client', () => ({ default: http }));
const id = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const createdAt = '2026-12-01T00:00:00.000Z';
const person = { id, email: 'synthetic@example.test', fullName: 'Fixture' };
const user = { ...person, status: 'active', createdAt, lastLoginAt: null, roles: [] };
const role = { id, name: 'FIXTURE', description: null };
const permission = { id, action: 'read', resource: 'users' };
const meta = { page: 1, limit: 20, total: 1 };
const old = { tenantId: 'PRIVATE', passwordHash: 'PRIVATE', totpSecret: 'PRIVATE', employeeCode: 'PRIVATE',
    oldValue: 'PRIVATE', newValue: 'PRIVATE', userAgent: 'PRIVATE', failedLoginAttempts: 1 };
const row = { id, action: 'LOGIN', resourceType: 'users', resourceId: id, createdAt, user: person, ipAddress: null };
const wire = (data: unknown, fields: object = {}, status = 200) => ({ status, data: { success: true, data, ...fields } });

describe('identity API reads legacy v1 without trusting undeclared fields', () => {
    beforeEach(() => { vi.resetAllMocks(); });

    it('rejects duplicate assignments locally and keeps omitted roles distinct from removal', async () => {
        await expect(identityApi.createUser({ ...person, password: 'synthetic-password', roleIds: [id, id] }))
            .rejects.toBeInstanceOf(IdentityContractError);
        await expect(identityApi.updateUser(id, { roleIds: [other, id, other] })).rejects.toBeInstanceOf(IdentityContractError);
        expect(http.post).not.toHaveBeenCalled();
        expect(http.put).not.toHaveBeenCalled();
        http.put.mockResolvedValue(wire({ ...person, status: 'active', updatedAt: createdAt }));
        await identityApi.updateUser(id, { fullName: person.fullName });
        await identityApi.updateUser(id, { roleIds: [] });
        expect(http.put.mock.calls.map(call => call.slice(0, 2))).toEqual([
            ['/users/' + id, { fullName: person.fullName }], ['/users/' + id, { roleIds: [] }],
        ]);
    });

    it('checks the login subject, token pair and subsequent authenticated profile together', async () => {
        const signal = new AbortController().signal;
        const pair = { user: person, accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh' };
        http.post.mockResolvedValueOnce(wire({ ...pair, ...old, user: { ...person, ...old } }));
        expect(await identityApi.login(person.email, 'synthetic-login', signal)).toEqual(pair);
        expect(http.post).toHaveBeenCalledWith('/auth/login', { email: person.email, password: 'synthetic-login' }, { signal });
        const profile = { ...user, permissions: ['read:users'] };
        http.get.mockResolvedValueOnce(wire({ ...profile, ...old })).mockResolvedValueOnce(wire({ ...profile, id: other }));
        expect(await identityApi.profile(signal, person)).toEqual(profile);
        await expect(identityApi.profile(signal, person)).rejects.toBeInstanceOf(IdentityContractError);
        http.post.mockResolvedValueOnce(wire({ ...pair, user: { ...person, email: 'other@example.test' } }));
        await expect(identityApi.login(person.email, 'synthetic-login', signal)).rejects.toBeInstanceOf(IdentityContractError);
        http.post.mockResolvedValueOnce(wire({ message: 'Logged out successfully' }));
        await expect(identityApi.logout()).resolves.toEqual({ message: 'Logged out successfully' });
    });

    it('rejects ambiguous versions, missing grants, unknown statuses and wrong pages before exposing a result', async () => {
        for (const response of [
            wire({ ...user, permissions: [] }, {}, 202),
            wire({ ...user, permissions: [] }, { version: 2 }), wire({ ...user, permissions: [], schemaVersion: 2 }),
            wire({ ...user, permissions: [] }, { resultVersion: '1' }), wire({ ...user }),
            wire({ ...user, permissions: ['*'], status: 'suspended' }),
            wire({ ...user, permissions: ['*'], status: 'pending_verification' }),
            wire({ ...user, permissions: [], status: 'other' }), wire({ ...user, permissions: [] }, { success: false }),
        ]) {
            http.get.mockResolvedValueOnce(response);
            await expect(identityApi.profile(new AbortController().signal)).rejects.toBeInstanceOf(IdentityContractError);
        }
        http.get.mockResolvedValueOnce(wire([{ ...user, ...old }], { meta }));
        expect(await identityApi.users()).toEqual({ success: true, data: [user], meta });
        http.get.mockResolvedValueOnce(wire([user], { meta }));
        await expect(identityApi.users({ page: 2 })).rejects.toBeInstanceOf(IdentityContractError);
        http.get.mockResolvedValueOnce(wire([{ ...row, ...old, user: { ...person, ...old } }], { meta }));
        expect(await identityApi.auditLogs()).toEqual({ success: true, data: [row], meta });
        http.get.mockResolvedValueOnce(wire([row], { meta }));
        await expect(identityApi.auditLogs({ limit: 5 })).rejects.toBeInstanceOf(IdentityContractError);
    });

    it('checks user IDs and mutation acknowledgements without reissuing a write', async () => {
        const detail = { ...user, updatedAt: createdAt };
        http.get.mockResolvedValueOnce(wire({ ...detail, ...old })).mockResolvedValueOnce(wire({ ...detail, id: other }));
        expect(await identityApi.user(id)).toEqual(detail);
        await expect(identityApi.user(id)).rejects.toBeInstanceOf(IdentityContractError);
        const created = { ...person, status: 'active', createdAt };
        http.post.mockResolvedValueOnce(wire({ ...created, ...old }, {}, 201));
        expect(await identityApi.createUser({ ...person, password: 'synthetic-login', ...old })).toEqual(created);
        expect(http.post).toHaveBeenCalledWith('/users', { email: person.email, fullName: person.fullName, password: 'synthetic-login' });
        http.post.mockResolvedValueOnce(wire(created, {}, 202));
        await expect(identityApi.createUser({ ...person, password: 'synthetic-login' })).rejects.toBeInstanceOf(IdentityContractError);
        expect(http.post).toHaveBeenCalledTimes(2);
        http.put.mockResolvedValueOnce(wire({ ...person, id: other, status: 'active', updatedAt: createdAt }));
        await expect(identityApi.updateUser(id, { status: 'active' })).rejects.toBeInstanceOf(IdentityContractError);
        expect(http.put).toHaveBeenCalledTimes(1);
        http.delete.mockResolvedValueOnce(wire({ message: 'User deactivated successfully' }, { resultVersion: 2 }));
        await expect(identityApi.deleteUser(id)).rejects.toBeInstanceOf(IdentityContractError);
        expect(http.delete).toHaveBeenCalledTimes(1);
    });

    it('uses the mounted permission route and checks the exact replacement set', async () => {
        const access = { ...role, permissions: [permission] };
        const list = [{ ...access, createdAt, isSystem: false }];
        const set = [{ ...permission, description: null, createdAt, updatedAt: createdAt }];
        http.get.mockResolvedValueOnce(wire(list)).mockResolvedValueOnce(wire(set));
        expect(await identityApi.roles()).toEqual(list);
        expect(await identityApi.permissions()).toEqual(set);
        expect(http.get.mock.calls.map(call => call[0])).toEqual(['/roles', '/roles/permissions']);
        http.put.mockResolvedValueOnce(wire(access)).mockResolvedValueOnce(wire(access));
        expect(await identityApi.replacePermissions(id, [id])).toEqual(access);
        await expect(identityApi.replacePermissions(id, [other])).rejects.toBeInstanceOf(IdentityContractError);
        const created = { ...role, permissions: [{ action: 'read', resource: 'users' }] };
        http.post.mockResolvedValueOnce(wire(created, {}, 201)).mockResolvedValueOnce(wire(created));
        expect(await identityApi.createRole({ name: 'fixture', permissionIds: [id] })).toEqual(created);
        await expect(identityApi.createRole({ name: 'fixture', permissionIds: [id] })).rejects.toBeInstanceOf(IdentityContractError);
        expect(http.post).toHaveBeenCalledTimes(2);
    });

    it('retains the known plan, location and policy fields and verifies the requested policy revision', async () => {
        const plan = { plan: 'pro', features: ['auth'] };
        const location = { id, code: 'A', name: 'Fixture' };
        http.get.mockResolvedValueOnce(wire({ ...plan, ...old })).mockResolvedValueOnce(wire([{ ...location, ...old }]));
        expect(await identityApi.plan()).toEqual(plan);
        expect(await identityApi.stockLocations()).toEqual([location]);
        const change = { id, kind: 'ACTIVATE', reason: 'Fixture', proposalId: other, expectedRevision: 4 };
        http.post.mockResolvedValueOnce(wire({ id, revision: 5 })).mockResolvedValueOnce(wire({ id, revision: 6 }));
        expect(await identityApi.changePolicy(change)).toEqual({ id, revision: 5 });
        await expect(identityApi.changePolicy(change)).rejects.toBeInstanceOf(IdentityContractError);
        await expect(identityApi.changePolicy({ ...change, actorId: other })).rejects.toBeInstanceOf(IdentityContractError);
        expect(http.post).toHaveBeenCalledTimes(2);
    });
});
