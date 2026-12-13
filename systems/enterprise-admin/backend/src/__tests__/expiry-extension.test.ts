import express from 'express';
import request from 'supertest';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveModule, type Manifest } from '../platform/extensions/manifest';
import extensionRoutes from '../composition/module-registry';
import { verifyAccessToken } from '../lib/jwt';

const { disabledAudit } = vi.hoisted(() => ({ disabledAudit: vi.fn() }));
vi.mock('../platform/access/extension-audit', () => ({ recordDisabledRead: disabledAudit }));
vi.mock('../lib/prisma', async () => {
  const { mockAccessDatabase } = await import('./helpers/mock-access-db');
  return { basePrisma: mockAccessDatabase([
    { id: 'reader', tenantId: 'store', grants: ['read:products'] },
    { id: 'other', tenantId: 'second', grants: ['read:products'] },
    { id: 'no-grant', tenantId: 'store', grants: [] },
  ]) };
});
vi.mock('../lib/jwt', () => ({ verifyAccessToken: vi.fn() }));

const actor = { storeId: 'store', permissions: ['read:products'] };
const settings = { storeId: actor.storeId, configVersion: 1, enabled: true, config: { previewLimit: 4 } };
const manifest: Manifest = {
  id: 'preview', version: 1, coreApiRange: [1, 2], capabilities: ['read:products'],
  configVersion: 1, configSchema: z.strictObject({ previewLimit: z.number().int().positive() }),
  dependencies: [{ id: 'peer', versions: [1, 2] }],
  slot: 'inventory.workbench', route: '/near-expiry-assistant',
  subscriptions: [], migrations: [], disable: 'stop-new-reads',
};
const peer: Manifest = { ...manifest, id: 'peer', dependencies: [] };

describe('host denial audit', () => {
  it('records only a valid same-store disable and withholds the response on audit failure', async () => {
    const app = express().use('/extensions', extensionRoutes);
    const read = () => request(app).get('/extensions/near-expiry-assistant').set('Authorization', 'Bearer synthetic');
    vi.mocked(verifyAccessToken).mockReturnValue({ userId: 'reader', email: 'synthetic@example.invalid', permissions: actor.permissions });
    disabledAudit.mockReset();
    try {
      for (const storeId of ['second', 'store']) {
        vi.stubEnv('PHARMACY_EXPIRY_ASSISTANT', JSON.stringify({ ...settings, storeId, enabled: false }));
        expect((await read().expect(200)).body.data.config).toBeNull();
      }
      expect(disabledAudit).toHaveBeenCalledTimes(1);
      expect(disabledAudit).toHaveBeenCalledWith({ tenantId: 'store', storeId: 'store', actorId: 'reader' }, 'near-expiry-assistant');
      disabledAudit.mockRejectedValueOnce(new Error('private-sentinel'));
      const blocked = await read().expect(503);
      expect(blocked.body.error.code).toBe('MODULE_UNAVAILABLE');
      expect(blocked.text).not.toContain('private-sentinel');
      vi.stubEnv('PHARMACY_EXPIRY_ASSISTANT', JSON.stringify(settings));
      expect((await read().expect(200)).body.data.config).toEqual(settings.config);
      expect(disabledAudit).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('first-party modules', () => {
  function inspect(main: Manifest = manifest, dependencies: Manifest[] = [peer], grant = actor, id = 'preview') {
    const catalog = new Map([main, ...dependencies].map(entry => [entry.id, entry]));
    return resolveModule(id, catalog, new Map([['preview', settings], ['peer', settings]]), grant);
  }
  it('resolves only installed, authorized, compatible readers and their peers', () => {
    expect(inspect()).toEqual({
      installed: true, authorized: true, enabled: true, configured: true, compatible: true,
      health: 'ready', config: settings.config,
    });
    expect(inspect(manifest, [peer], actor, 'unreviewed')).toMatchObject({ installed: false, health: 'unavailable' });
    expect(inspect(peer, [], { ...actor, permissions: [] }, 'peer')).toMatchObject({
      authorized: false, enabled: true, compatible: true, configured: true, health: 'disabled',
    });
    expect(inspect(manifest, [peer], { ...actor, storeId: 'second' })).not.toHaveProperty('config');
  });
  it('rejects missing, incompatible, or cyclic dependencies and unsupported schema upgrades', () => {
    for (const state of [
      inspect(manifest, []), inspect(manifest, [{ ...peer, version: 2 }]),
      inspect(manifest, [{ ...peer, dependencies: [{ id: 'preview', versions: [1, 2] }] }]),
      inspect({ ...manifest, version: 0 }), inspect({ ...manifest, coreApiRange: [2, 3] }), inspect({ ...manifest, configVersion: 2 }),
    ]) {
      expect(state).toMatchObject({ compatible: false, health: 'invalid' });
      expect(state).not.toHaveProperty('config');
    }
  });
  it('contains malformed or throwing config validators without poisoning the next check', () => {
    expect(inspect({ ...manifest, configSchema: undefined as never }).health).toBe('invalid');
    expect(inspect({ ...manifest, configSchema: z.unknown().transform(() => { throw new Error('fixture'); }) }).health).toBe('invalid');
    expect(inspect().health).toBe('ready');
  });
});

describe('workbench slot HTTP gates with synthetic membership and token verification', () => {
  const path = '/extensions/near-expiry-assistant';
  const app = express().use('/extensions', extensionRoutes);
  const read = () => request(app).get(path).set('Authorization', 'Bearer synthetic');
  const configure = (raw: unknown) => vi.stubEnv('PHARMACY_EXPIRY_ASSISTANT', JSON.stringify(raw));
  const identity = (userId = 'reader', permissions = actor.permissions) =>
    vi.mocked(verifyAccessToken).mockReturnValue({ userId, email: 'synthetic@example.invalid', permissions });
  beforeEach(() => { identity(); configure(settings); });
  afterEach(() => vi.unstubAllEnvs());

  const previewPath = '/extensions/replenishment-preview';
  const preview = () => request(app).get(previewPath).set('Authorization', 'Bearer synthetic');
  const install = (overrides = {}) => vi.stubEnv('PHARMACY_REPLENISHMENT_PREVIEW',
    JSON.stringify({ ...settings, config: {}, ...overrides }));

  it('keeps the two readers independently configured, disabled and re-enabled', async () => {
    vi.stubEnv('PHARMACY_REPLENISHMENT_PREVIEW', undefined);
    expect((await preview().expect(200)).body.data.config).toBeNull();
    install();
    const { body, headers } = await preview().expect(200);
    expect(body).toEqual({ success: true, data: {
      id: 'replenishment-preview', version: 1, storeId: 'store', slot: 'inventory.workbench', config: {},
    } });
    expect(headers['cache-control']).toContain('no-store');
    install({ enabled: false });
    expect((await preview().expect(200)).body.data.config).toBeNull();
    expect((await read().expect(200)).body.data.config).toEqual(settings.config);
    install();
    configure({ ...settings, enabled: false });
    expect((await read().expect(200)).body.data.config).toBeNull();
    expect((await preview().expect(200)).body).toEqual(body);
    configure({ ...settings, configVersion: 5 });
    await read().expect(503);
    expect((await preview().expect(200)).body).toEqual(body);
  });

  it('does not accept a target, policy, wrong version or unknown settings', async () => {
    for (const invalid of [{ config: { target: 60 } }, { config: settings.config },
      { config: { script: 'private-sentinel' } }, { configVersion: 2 }, { enabled: 'true' }, { config: null }]) {
      install(invalid);
      const response = await preview().expect(503);
      expect(response.body.error.code).toBe('MODULE_UNAVAILABLE');
      expect(response.text).not.toContain('private-sentinel');
      expect((await read().expect(200)).body.data.config).toEqual(settings.config);
    }
    install();
    await preview().query({ target: '60' }).expect(400);
    await request(app).post(previewPath).set('Authorization', 'Bearer synthetic').expect(404);
  });

  it('requires the same store, authenticated reader, token permission and live grant for each trial', async () => {
    install();
    await request(app).get(previewPath).expect(401);
    await preview().set('x-store-id', 'second').expect(403);
    await preview().set('x-tenant-id', 'second').expect(401);
    identity('other');
    expect((await preview().expect(200)).body.data).toMatchObject({ storeId: 'second', config: null });
    identity('reader', []);
    await preview().expect(403);
    identity('no-grant');
    await preview().expect(403);
  });

  it('returns only the read slot and honors disable, unconfigured and re-enable without restarting', async () => {
    const { body, headers } = await read().expect(200);
    expect(body).toEqual({ success: true, data: {
      id: 'near-expiry-assistant', version: 1, storeId: 'store', slot: 'inventory.workbench', config: settings.config,
    } });
    expect(headers['cache-control']).toContain('no-store');
    configure({ ...settings, enabled: false });
    expect((await read().expect(200)).body.data.config).toBeNull();
    vi.stubEnv('PHARMACY_EXPIRY_ASSISTANT', undefined);
    expect((await read().expect(200)).body.data.config).toBeNull();
    configure(settings);
    expect((await read().expect(200)).body).toEqual(body);
  });

  it('requires both token ceiling and live grants and refuses client-selected installation or scope', async () => {
    await request(app).get(path).expect(401);
    await read().query({ enabled: 'true' }).expect(400);
    await read().set('x-store-id', 'second').expect(403);
    await read().set('x-tenant-id', 'second').expect(401);
    identity('other');
    expect((await read().expect(200)).body.data).toMatchObject({ storeId: 'second', config: null });
    identity('reader', []);
    await read().expect(403);
    identity('no-grant');
    await read().expect(403);
    await request(app).post(path).expect(404);
    await request(app).get('/extensions/unreviewed').expect(404);
  });

  it('never echoes invalid local settings or falls back to active', async () => {
    for (const raw of [
      '{', JSON.stringify({ ...settings, configVersion: 2 }),
      JSON.stringify({ ...settings, enabled: 'true' }),
      ...[0, 26, 3.5, '3'].map(previewLimit => JSON.stringify({ ...settings, config: { previewLimit } })),
      JSON.stringify({ ...settings, config: { previewLimit: 2, script: 'private-sentinel' } }),
    ]) {
      vi.stubEnv('PHARMACY_EXPIRY_ASSISTANT', raw);
      const response = await read().expect(503);
      expect(response.body.error.code).toBe('MODULE_UNAVAILABLE');
      expect(response.text).not.toContain('private-sentinel');
    }
  });
});
