import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { AppError } from '../../lib/errors';
import { tenantContext } from '../../lib/tenant.context';
import { requirePermission } from '../../middleware/rbac.middleware';
import { requirePlan } from '../../middleware/plan.middleware';
import { fileDenied, releaseFile, type FileRule } from './file-release';

const db = vi.hoisted(() => ({
  write: vi.fn(), read: vi.fn(), open: vi.fn(), events: [] as string[],
}));
vi.mock('./capabilities', () => ({ currentAccess: db.read }));
vi.mock('../recovery/runtime-hold', () => ({ assertDatabaseWriteOpen: db.open }));
vi.mock('./scoped-db', () => ({
  withScopedTransaction: async (_scope: unknown, run: (tx: unknown) => Promise<unknown>, level?: string) => {
    db.events.push(level ?? 'begin');
    const value = await run({ auditLog: { create: db.write } });
    db.events.push('commit');
    return value;
  },
}));

const identity = { tenantId: 'A', storeId: 'A1', actorId: 'operator' };
const rule: FileRule = {
  target: 'products.xlsx', required: ['read:products'], starter: true,
  fields: grants => grants.includes('read:reports') ? ['cost'] : [],
};
const grants = ['read:products', 'read:reports'];
const bytes = Buffer.from('private bytes');
function request<T>(action: () => T, permissions = grants, plan = 'starter') {
  return tenantContext.run({ ...identity, plan, requestPermissions: Object.freeze([...permissions]) }, action);
}
function audit(action: string, reason: string, fields: string[] = []) {
  expect(db.write.mock.calls).toEqual([[{ data: {
    tenantId: 'A', storeId: 'A1', userId: 'operator', action, resourceType: 'FileExport',
    resourceId: 'products.xlsx', reason, newValue: JSON.stringify({ version: 1, fields }),
  } }]]);
}

describe('authenticated file release', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.events.length = 0;
    db.read.mockResolvedValue({ permissions: grants, plan: 'pro' });
    db.write.mockImplementation(async () => { db.events.push('audit'); });
  });

  it('finishes serialization outside the final transaction and waits for the audit commit', async () => {
    const result = await request(() => releaseFile(rule, async permissions => {
      expect(permissions).toEqual(grants);
      db.events.push('prepared');
      return bytes;
    }));
    expect(result).toBe(bytes);
    expect(db.read).toHaveBeenCalledWith(expect.anything(), identity);
    expect(db.events).toEqual(['prepared', 'RepeatableRead', 'audit', 'commit']);
    audit('FILE_RELEASE_ALLOWED', 'DELIVERY', ['cost']);
  });

  it('cannot widen a narrow request after access is restored', async () => {
    await request(() => releaseFile(rule, async permissions => {
      expect(permissions).toEqual(['read:products']);
      return bytes;
    }), ['read:products']);
    audit('FILE_RELEASE_ALLOWED', 'DELIVERY');
  });

  it.each([
    { plan: 'free', permissions: grants },
    { plan: 'starter', permissions: ['read:reports'] },
    { plan: 'starter', permissions: ['read:products'] },
    { plan: 'unknown', permissions: grants },
  ])('commits refusal if the approved projection is lost during export', async access => {
    await expect(request(() => releaseFile(rule, async () => {
      db.read.mockResolvedValueOnce(access);
      return bytes;
    }))).rejects.toMatchObject({ statusCode: 403 });
    expect(db.events).toEqual(['RepeatableRead', 'audit', 'commit']);
    audit('FILE_RELEASE_DENIED', 'DELIVERY');
  });

  it('also records a store membership change without returning bytes', async () => {
    db.read.mockRejectedValueOnce(new AppError(403, 'no membership'));
    await expect(request(() => releaseFile(rule, async () => bytes))).rejects.toMatchObject({ statusCode: 403 });
    audit('FILE_RELEASE_DENIED', 'DELIVERY');
  });

  it.each([403, 404])('preserves the original preparation status %i', async status => {
    const error = new AppError(status, 'private detail');
    await expect(request(() => releaseFile(rule, async () => { throw error; }))).rejects.toBe(error);
    audit('FILE_RELEASE_DENIED', 'PREPARATION');
  });

  it.each([400, 409, 503])('does not report a processing error %i as a release', async status => {
    const error = new AppError(status, 'not ready');
    await expect(request(() => releaseFile(rule, async () => { throw error; }))).rejects.toBe(error);
    expect(db.write).not.toHaveBeenCalled();
  });

  it('fails closed on HOLD, lookup and audit failures', async () => {
    const deliver = () => request(() => releaseFile(rule, async () => bytes));
    db.open.mockRejectedValueOnce(new AppError(503, 'HOLD'));
    await expect(deliver()).rejects.toMatchObject({ statusCode: 503 });
    expect(db.read).not.toHaveBeenCalled();
    db.read.mockRejectedValueOnce(new Error('unavailable'));
    await expect(deliver()).rejects.toThrow('unavailable');
    expect(db.write).not.toHaveBeenCalled();
    db.write.mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(deliver()).rejects.toThrow('audit unavailable');
    expect(db.events).not.toContain('commit');
  });

  it('requires an authenticated HTTP ceiling before preparing anything', async () => {
    const make = vi.fn();
    await expect(releaseFile(rule, make)).rejects.toMatchObject({ statusCode: 401 });
    expect(db.write).not.toHaveBeenCalled();
    await expect(request(() => releaseFile(rule, make), [])).rejects.toMatchObject({ statusCode: 403 });
    expect(make).not.toHaveBeenCalled();
    audit('FILE_RELEASE_DENIED', 'ENTRY');
  });

  it.each(['permission', 'plan'])('waits for the authenticated %s denial audit', async kind => {
    const denied = fileDenied(rule.target);
    const guard = kind === 'permission'
      ? requirePermission('read:products', denied) : requirePlan('starter', denied);
    const req = { user: { permissions: [] } } as unknown as Request;
    const res = { status: (code: number) => ({ json: () => db.events.push(String(code)) }) } as unknown as Response;
    const next = vi.fn();
    await request(() => guard(req, res, next), [], 'free');
    expect(db.events).toEqual(['begin', 'audit', 'commit', '403']);
    expect(next).not.toHaveBeenCalled();
    audit('FILE_RELEASE_DENIED', 'ENTRY');
  });
});
