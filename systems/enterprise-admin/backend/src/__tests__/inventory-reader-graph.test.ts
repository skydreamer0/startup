import express from 'express';
import request from 'supertest';
import { z } from 'zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inventoryReaderRoutes } from '../composition/inventory-readers';
import { verifyAccessToken } from '../lib/jwt';
import type { Manifest } from '../platform/extensions/manifest';

vi.mock('../lib/prisma', async () => {
  const { mockAccessDatabase } = await import('./helpers/mock-access-db');
  return { basePrisma: mockAccessDatabase([
    { id: 'reader', tenantId: 'store', grants: ['read:products'] },
    { id: 'revoked', tenantId: 'store', grants: [] },
    { id: 'other', tenantId: 'second', grants: ['read:products'] },
  ]) };
});
vi.mock('../lib/jwt', () => ({ verifyAccessToken: vi.fn() }));

function identity(userId = 'reader', permissions = ['read:products']) {
  vi.mocked(verifyAccessToken).mockReturnValue({ userId, email: 'reader@example.invalid', permissions });
}
function reader(id: string, ...peers: string[]): Manifest {
  return {
    id, route: ('/' + id) as Manifest['route'], version: 1, coreApiRange: [1, 2],
    dependencies: peers.map(peer => ({ id: peer, versions: [1, 2] })),
    slot: 'inventory.workbench', capabilities: ['read:products'], configVersion: 1,
    configSchema: z.strictObject({ label: z.string() }),
    subscriptions: [], migrations: [], disable: 'stop-new-reads',
  };
}
const local = (label: string, patch: Record<string, unknown> = {}) => JSON.stringify({
  storeId: 'store', configVersion: 1, enabled: true, config: { label }, ...patch,
});
function mount(entries: Parameters<typeof inventoryReaderRoutes>[0]) {
  const app = express().use('/extensions', inventoryReaderRoutes(entries));
  return (id = 'main') => request(app).get('/extensions/' + id).set('Authorization', 'Bearer synthetic');
}

describe('HTTP activation of a compiled inventory reader graph', () => {
  beforeEach(() => identity());

  it('reads a diamond once, isolates an unrelated failure and never returns a peer configuration', async () => {
    const shared = vi.fn(() => local('private-peer'));
    const broken = vi.fn(() => { throw new Error('private-error'); });
    const get = mount([
      [reader('main', 'left', 'right'), () => local('public')],
      [reader('left', 'shared'), () => local('private-left')],
      [reader('right', 'shared'), () => local('private-right')],
      [reader('shared'), shared], [reader('broken'), broken],
    ]);
    expect(shared).not.toHaveBeenCalled();
    const first = await get().expect(200);
    expect(first.body).toEqual({ success: true, data: {
      id: 'main', version: 1, storeId: 'store', slot: 'inventory.workbench', config: { label: 'public' },
    } });
    expect(first.headers['cache-control']).toContain('no-store');
    expect(shared).toHaveBeenCalledTimes(1);
    expect(broken).not.toHaveBeenCalled();
    expect((await get('broken').expect(503)).text).not.toContain('private-error');
    shared.mockReturnValueOnce(local('private-peer', { enabled: false }));
    expect((await get().expect(503)).body.error.code).toBe('MODULE_UNAVAILABLE');
    expect((await get().expect(200)).body).toEqual(first.body);
    expect(shared).toHaveBeenCalledTimes(3);
  });

  it('checks live authorization and scope before exposing or traversing installations', async () => {
    const source = vi.fn(() => local('private-peer'));
    const get = mount([[reader('main', 'peer'), () => local('main')], [reader('peer'), source]]);
    await get().query({ peer: 'other' }).expect(400);
    await get().set('x-store-id', 'second').expect(403);
    identity('reader', []);
    await get().expect(403);
    identity('revoked');
    await get().expect(403);
    identity('other');
    expect((await get().expect(200)).body.data).toMatchObject({ storeId: 'second', config: null });
    expect(source).not.toHaveBeenCalled();
    identity();
    await get().expect(200);
    expect(source).toHaveBeenCalledTimes(1);
  });

  it('rejects absent, foreign, invalid, upgraded and throwing peer settings without caching failure', async () => {
    const source = vi.fn<() => string | undefined>(() => local('private-peer'));
    const get = mount([[reader('main', 'peer'), () => local('main')], [reader('peer'), source]]);
    for (const value of [
      undefined, '{', local('private-peer', { storeId: 'second' }),
      local('private-peer', { configVersion: 2 }), local('private-peer', { config: { extra: true } }),
    ]) {
      source.mockReturnValueOnce(value);
      const result = await get().expect(503);
      expect(result.body.error.code).toBe('MODULE_UNAVAILABLE');
      expect(result.text).not.toContain('private-peer');
    }
    source.mockImplementationOnce(() => { throw new Error('private-error'); });
    expect((await get().expect(503)).text).not.toContain('private-error');
    await get().expect(200);
  });

  it('blocks missing, incompatible, cyclic and throwing dependencies while other readers still work', async () => {
    const peer = reader('peer');
    const broken: Manifest[] = [
      reader('another'), { ...peer, version: 2 }, { ...peer, coreApiRange: [2, 3] },
      reader('peer', 'main'), { ...peer, configSchema: undefined as never },
      { ...peer, configSchema: z.unknown().transform(() => { throw new Error('private-error'); }) },
    ];
    for (const dependency of broken) {
      const get = mount([
        [reader('main', 'peer'), () => local('main')], [dependency, () => local('peer')],
        [reader('independent'), () => local('independent')],
      ]);
      expect((await get().expect(503)).text).not.toContain('private-error');
      await get('independent').expect(200);
    }
  });

  it('does not mount duplicate or parameterized entries even when another reader depends on them', async () => {
    const source = vi.fn(() => local('peer'));
    const get = mount([
      [reader('main', 'peer'), () => local('main')], [reader('peer'), source], [reader('peer'), source],
      [reader(':anything'), source], [{ ...reader('alias'), route: '/independent' }, source],
      [reader('independent'), () => local('independent')],
    ]);
    await get('peer').expect(404);
    await get('unknown').expect(404);
    await get().expect(503);
    expect((await get('independent').expect(200)).body.data.id).toBe('independent');
    expect(source).not.toHaveBeenCalled();
  });
});
