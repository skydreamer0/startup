import { Router } from 'express';
import { z } from 'zod';
import { routePolicy } from '../lib/admin-route-policy';
import { AppError } from '../lib/errors';
import { recordDisabledRead } from '../platform/access/extension-audit';
import { requireRequestScope } from '../platform/access/request-context';
import { resolveModule, type Manifest } from '../platform/extensions/manifest';

type Reader = readonly [Manifest, () => string | undefined];

// Only the composition root supplies compiled readers. No registration, route,
// path or setting name comes from a request or from installation data.
export function inventoryReaderRoutes(entries: readonly Reader[]): Router {
  const router = Router();
  const registry = new Map<string, Manifest>();
  const sources = new Map<string, Reader[1]>();
  const seen = new Set<string>();
  for (const [manifest, source] of entries) {
    const { id } = manifest;
    if (seen.has(id)) {
      registry.delete(id);
      sources.delete(id);
      continue;
    }
    seen.add(id);
    // Ambiguous ids and dynamic routes must not shadow another reader.
    if (!/^[a-z][a-z0-9-]*$/.test(id) || manifest.route !== '/' + id) continue;
    registry.set(id, manifest);
    sources.set(id, source);
  }

  // The resolver visits only reachable installations, once per request. It
  // contains errors from a source or validator and never caches across actors.
  const settings = {
    get(id: string) {
      const raw = sources.get(id)?.();
      if (raw === undefined) return undefined;
      try { return JSON.parse(raw) as unknown; } catch { return null; }
    },
  };

  for (const manifest of registry.values()) {
    router.get(manifest.route, (_req, res, next) => {
      res.set('Cache-Control', 'private, no-store');
      next();
    }, ...routePolicy({ permission: manifest.capabilities[0], validation: { query: z.strictObject({}) } }), async (req, res, next) => {
      const scope = requireRequestScope();
      const { storeId } = scope;
      const state = resolveModule(manifest.id, registry, settings, { storeId, permissions: req.user!.permissions });
      if (state.health === 'disabled' && state.authorized && !state.enabled) {
        try {
          await recordDisabledRead(scope, manifest.id);
        } catch (error) {
          if (error instanceof AppError && error.errorCode === 'RECOVERY_HOLD') return next(error);
          res.status(503).json({ success: false, error: { code: 'MODULE_UNAVAILABLE', message: 'Module unavailable' } });
          return;
        }
      }
      if (state.health === 'invalid') {
        res.status(503).json({ success: false, error: { code: 'MODULE_UNAVAILABLE', message: 'Module unavailable' } });
        return;
      }
      res.json({ success: true, data: {
        id: manifest.id, version: manifest.version, slot: manifest.slot, storeId,
        config: state.health === 'ready' ? state.config : null,
      } });
    });
  }
  return router;
}
