import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { PrismaClient } from '@prisma/client';
import app from '../app';
import { basePrisma } from '../lib/prisma';
import { hashPassword } from '../lib/password';
import { authCredential, buildAuthFixture, seedAuthFixture } from '../../scripts/admin-auth-fixture.mjs';

const url = process.env.AR00_OWNED_DATABASE_URL;
if (!url || url !== process.env.DATABASE_URL || !/^postgresql:\/\/test@127\.0\.0\.1:\d+\/ar00_[0-9a-f]{32}$/.test(url)) {
  throw new Error('Run this overlay with the AR-00 owner runner');
}
const db = new PrismaClient({ datasources: { db: { url } } });
let server: Server, origin: string, admin: string, reader: string;
let tenantId: string, adminId: string, initialRole: string, newRole: string;
let readDashboard: string, readSales: string;
let tableNames: string[] = [];
type Row = Record<string, unknown>;
type Snapshot = Record<string, Row[]>;

async function request(method: string, route: string, token?: string, body?: object) {
  const response = await fetch(origin + '/api/v1/admin' + route, { method, headers: {
    ...(token ? { authorization: 'Bearer ' + token } : {}),
    ...(body ? { 'content-type': 'application/json' } : {}),
  }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
  return { status: response.status, body: await response.json() };
}
async function snapshot(): Promise<Snapshot> {
  const result: Snapshot = {};
  for (const table of tableNames) {
    const entries = await db.$queryRawUnsafe<{ row: Row }[]>(
      'SELECT to_jsonb(t) AS row FROM "' + table + '" t ORDER BY to_jsonb(t)::text');
    result[table] = entries.map(entry => entry.row);
  }
  return result;
}
function unchanged(before: Snapshot, after: Snapshot, allowed: Record<string, (row: Row) => boolean> = {}) {
  function digest(rows: Row[], keepOut?: (row: Row) => boolean) {
    return createHash('sha256').update(JSON.stringify(rows.filter(row => !keepOut?.(row)))).digest('hex');
  }
  for (const table of tableNames) expect(digest(after[table], allowed[table]), table).toBe(digest(before[table], allowed[table]));
}
async function readerDenied(method: string, route: string, body?: object) {
  const before = await snapshot();
  expect((await request(method, route, reader, body)).status).toBe(403);
  unchanged(before, await snapshot());
}
async function employee() {
  return db.user.create({ data: { tenantId, email: randomUUID() + '@access.example.test',
    fullName: 'Original staff', passwordHash: 'inactive synthetic credential',
    userRoles: { create: { roleId: initialRole } } } });
}

describe.sequential('AR-00 native administrative access commands', () => {
  beforeAll(async () => {
    expect(await db.tenant.count()).toBe(0);
    tableNames = (await db.$queryRaw<{ name: string }[]>`SELECT tablename AS name FROM pg_tables
      WHERE schemaname='public' AND tablename <> '_prisma_migrations' ORDER BY tablename`).map(t => t.name);
    expect(tableNames.length).toBeGreaterThan(30);
    for (const name of tableNames) expect(name).toMatch(/^[a-z_]+$/);
    const f = await buildAuthFixture(randomUUID(), hashPassword);
    await seedAuthFixture(db, f);
    tenantId = f.ids.tenant;
    adminId = f.ids.allowed;
    initialRole = f.ids.deniedRole;
    for (const [action, resource] of [['update', 'users'], ['delete', 'users'], ['create', 'roles'], ['update', 'roles']]) {
      const p = await db.permission.create({ data: { action, resource } });
      await db.rolePermission.create({ data: { roleId: f.ids.allowedRole, permissionId: p.id } });
    }
    readDashboard = (await db.permission.findFirstOrThrow({ where: { action: 'read', resource: 'dashboard' } })).id;
    readSales = (await db.permission.findFirstOrThrow({ where: { action: 'read', resource: 'reports' } })).id;
    newRole = (await db.role.create({ data: { tenantId, name: 'RECEIVING ASSISTANT' } })).id;
    const other = await db.tenant.create({ data: { name: 'Second synthetic shop', slug: 'second-ar00' } });
    const otherRole = await db.role.create({ data: { tenantId: other.id, name: 'RECEIVING ASSISTANT',
      rolePermissions: { create: { permissionId: readSales } } } });
    await db.user.create({ data: { tenantId: other.id, email: 'staff@second.example.test', fullName: 'Original staff',
      passwordHash: 'inactive synthetic credential', userRoles: { create: { roleId: otherRole.id } } } });
    server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected loopback TCP server');
    origin = 'http://127.0.0.1:' + address.port;
    async function login(actor: string) {
      const { email, password } = authCredential(f, actor);
      const response = await request('POST', '/auth/login', undefined, { email, password });
      expect(response.status).toBe(200);
      return response.body.data.accessToken as string;
    }
    admin = await login('allowed');
    reader = await login('denied');
  });
  afterAll(async () => {
    if (server) await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await basePrisma.$disconnect(); await db.$disconnect();
  });

  it('PUT /users/:id updates a tenant employee, replaces their role links and records the actor', async () => {
    const staff = await employee();
    const route = '/users/' + staff.id;
    const body = { fullName: 'Receiving staff', roleIds: [newRole] };
    await readerDenied('PUT', route, body);
    const before = await snapshot();
    const response = await request('PUT', route, admin, body);
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ id: staff.id, fullName: body.fullName, status: 'active' });
    expect(await db.user.findUniqueOrThrow({ where: { id: staff.id } })).toMatchObject({ tenantId, fullName: body.fullName });
    expect(await db.userRole.findMany({ where: { userId: staff.id } })).toEqual([{ userId: staff.id, roleId: newRole }]);
    const [log] = await db.auditLog.findMany({ where: { action: 'UPDATE_USER', resourceId: staff.id } });
    expect(log).toMatchObject({ userId: adminId, tenantId, resourceType: 'users' });
    expect(JSON.parse(log.oldValue!)).toMatchObject({ fullName: staff.fullName });
    expect(JSON.parse(log.newValue!)).toEqual(body);
    unchanged(before, await snapshot(), { users: row => row.id === staff.id, user_roles: row => row.user_id === staff.id,
      audit_logs: row => row.id === log.id });
  });

  it('DELETE /users/:id soft-deletes the tenant employee and records an audit event', async () => {
    const staff = await employee();
    const route = '/users/' + staff.id;
    await readerDenied('DELETE', route);
    const before = await snapshot();
    expect((await request('DELETE', route, admin)).status).toBe(200);
    const deleted = await db.user.findUniqueOrThrow({ where: { id: staff.id } });
    expect(deleted.deletedAt).toBeInstanceOf(Date);
    expect(deleted).toMatchObject({ tenantId, email: staff.email, fullName: staff.fullName, status: staff.status });
    const [log] = await db.auditLog.findMany({ where: { action: 'DELETE_USER', resourceId: staff.id } });
    expect(log).toMatchObject({ userId: adminId, tenantId, resourceType: 'users' });
    expect(JSON.parse(log.oldValue!)).toEqual({ email: staff.email, status: staff.status });
    unchanged(before, await snapshot(), { users: row => row.id === staff.id, audit_logs: row => row.id === log.id });
  });

  it('POST /roles creates a tenant role with the requested permission links', async () => {
    const body = { name: 'shift reviewer', description: 'Synthetic store role', permissionIds: [readDashboard] };
    await readerDenied('POST', '/roles', body);
    const before = await snapshot();
    const response = await request('POST', '/roles', admin, body);
    expect(response.status).toBe(201);
    const id = response.body.data.id;
    expect(response.body.data).toMatchObject({ name: 'SHIFT REVIEWER', permissions: [{ action: 'read', resource: 'dashboard' }] });
    expect(await db.role.findUniqueOrThrow({ where: { id } })).toMatchObject({ tenantId, name: 'SHIFT REVIEWER', isSystem: false });
    expect(await db.rolePermission.findMany({ where: { roleId: id } })).toEqual([{ roleId: id, permissionId: readDashboard }]);
    unchanged(before, await snapshot(), { roles: row => row.id === id, role_permissions: row => row.role_id === id });
  });

  it('PUT /roles/:id/permissions replaces the tenant role’s permission set', async () => {
    const role = await db.role.create({ data: { tenantId, name: 'SHIFT HANDOVER',
      rolePermissions: { create: { permissionId: readDashboard } } } });
    const route = '/roles/' + role.id + '/permissions', body = { permissionIds: [readSales] };
    await readerDenied('PUT', route, body);
    const before = await snapshot();
    const response = await request('PUT', route, admin, body);
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ id: role.id, permissions: [{ id: readSales, action: 'read', resource: 'reports' }] });
    expect(await db.rolePermission.findMany({ where: { roleId: role.id } })).toEqual([{ roleId: role.id, permissionId: readSales }]);
    unchanged(before, await snapshot(), { role_permissions: row => row.role_id === role.id });
  });
});
